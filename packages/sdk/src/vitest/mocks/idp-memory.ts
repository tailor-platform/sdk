import { timeAfter } from "./shared";
import type { IdpClientInstance, User } from "../../runtime/idp";

/**
 * A user that `mockIdp({ onUnhandled: "memory" })` keeps. Left out, the user is enabled, has no
 * password and no MFA factor, and `createdAt` is when the mock was acquired. The default of
 * `passwordUpdatedAt` is `createdAt` for a user with a password.
 *
 * **Beta:** This API may change in future releases.
 */
export interface MockStoredUser extends Partial<Omit<User, "id" | "name" | "mfaEnrolled">> {
  name: string;
  password?: string | undefined;
}

// A plain Map, since equality assertions tell a subclass apart from a Map.
function createStoredUsers(): Map<string, MockStoredUser> {
  const users = new Map<string, MockStoredUser>();
  const set = users.set.bind(users);
  return Object.defineProperty(users, "set", {
    value: (id: string, user: MockStoredUser) =>
      set(id, { ...user, disabled: user.disabled ?? false }),
    writable: true,
    configurable: true,
  });
}

function idpError(method: keyof IdpClientInstance, code: string, message: string): Error {
  return new Error(`${method} failed: code: '${code}', message: ${JSON.stringify(message)}`);
}

const INVALID_ARGUMENT = "Client specified an invalid argument";
const MAX_IDENTIFIERS = 100;

// The page token of a list with a query. Unlike that of a list without one, it is not a user ID.
const queryToken = (id: string) => btoa(`${encodeURIComponent(id)}:0`);

function idOfQueryToken(token: string): string {
  let decoded = "";
  try {
    decoded = atob(token);
  } catch {
    // Not base64, so the format check below refuses it.
  }
  const id = /^([^:]+):0$/.exec(decoded)?.[1];
  if (id !== undefined) return decodeURIComponent(id);
  throw idpError("users", INVALID_ARGUMENT, "invalid page token: invalid token format");
}

/**
 * Create `tailor.idp.Client` instances that keep the users of each namespace in memory.
 * @returns The clients, access to the kept users, and a way to remove them all
 */
export function createIdpMemory() {
  const acquiredAt = new Date().toISOString();
  const namespaces = new Map<string, Map<string, MockStoredUser>>();
  let nextUserNumber = 999_999;

  function stored(namespace: string): Map<string, MockStoredUser> {
    const users = namespaces.get(namespace) ?? createStoredUsers();
    namespaces.set(namespace, users);
    return users;
  }

  function toUser(id: string, user: MockStoredUser): User {
    const { name, password, disabled = false, createdAt = acquiredAt } = user;
    const { passwordUpdatedAt = password === undefined ? null : createdAt } = user;
    const mfaFactorIds = [...(user.mfaFactorIds ?? [])];
    const mfaEnrolled = mfaFactorIds.length > 0;
    return { id, name, disabled, createdAt, mfaEnrolled, mfaFactorIds, passwordUpdatedAt };
  }

  function client(namespace: string): IdpClientInstance {
    const users = stored(namespace);

    function find(method: keyof IdpClientInstance, id: string): MockStoredUser {
      const user = users.get(id);
      if (user) return user;
      const code = "The caller does not have permission to execute the specified operation";
      throw idpError(method, code, "permission denied");
    }

    const idOf = (name: string) => [...users].find(([, user]) => user.name === name)?.[0] ?? "";

    function requireFreeName(method: keyof IdpClientInstance, name: string, ownId = ""): void {
      if (["", ownId].includes(idOf(name))) return;
      const code = "Some entity that we attempted to create already exists";
      throw idpError(method, code, "user with the provided email already exists");
    }

    return {
      async users(options) {
        const { first, after, query } = options ?? {};
        const listed = [...(query?.ids ?? []), ...(query?.names ?? []).map(idOf)];
        if (listed.length > MAX_IDENTIFIERS) {
          const message = `too many identifiers: ${listed.length} exceeds maximum of ${MAX_IDENTIFIERS}`;
          throw idpError("users", INVALID_ARGUMENT, message);
        }
        const filtered = listed.length > 0;
        const ids = filtered
          ? [...new Set(listed)].filter((id) => users.has(id))
          : [...users.keys()].toSorted();
        let rest = ids;
        if (after && !filtered) rest = ids.filter((id) => id > after);
        else if (after) {
          const last = idOfQueryToken(after);
          rest = ids.includes(last) ? ids.slice(ids.indexOf(last) + 1) : [];
        }
        const size = first && first >= 1 ? Math.trunc(first) : 100;
        const page = rest.slice(0, size);
        // A list without a query has a token after every full page, even when nothing follows.
        const hasToken = filtered ? rest.length > size : page.length === size;
        const lastId = page.at(-1);
        const token = filtered && lastId !== undefined ? queryToken(lastId) : lastId;
        return {
          users: page.map((id) => toUser(id, find("users", id))),
          nextPageToken: hasToken ? (token ?? null) : null,
          totalCount: ids.length,
        };
      },
      user: async (userId) => toUser(userId, find("user", userId)),
      userByName: async (name) => toUser(idOf(name), find("userByName", idOf(name))),
      async createUser(input) {
        const { name, disabled } = input;
        const password = input.password ?? undefined;
        requireFreeName("createUser", name);
        // Counting down keeps the order of the IDs apart from the order of creation.
        while (users.has(`user-${nextUserNumber}`)) nextUserNumber--;
        const id = `user-${nextUserNumber--}`;
        const createdAt = new Date().toISOString();
        const passwordUpdatedAt = password === undefined ? null : createdAt;
        users.set(id, { name, password, disabled, createdAt, passwordUpdatedAt });
        return toUser(id, find("createUser", id));
      },
      async updateUser(input) {
        const { id, name, clearPassword, disabled } = input;
        const password = input.password ?? undefined;
        if (password !== undefined && clearPassword) {
          throw new Error("updateUser: cannot set password and clearPassword at the same time");
        }
        const updated = { ...find("updateUser", id) };
        const { passwordUpdatedAt } = toUser(id, updated);
        if (name !== undefined) requireFreeName("updateUser", name, id);
        updated.name = name ?? updated.name;
        updated.disabled = disabled ?? updated.disabled;
        if (password !== undefined || clearPassword) {
          updated.password = clearPassword ? undefined : password;
          updated.passwordUpdatedAt = clearPassword ? null : timeAfter(passwordUpdatedAt);
        }
        users.set(id, updated);
        return toUser(id, updated);
      },
      async deleteUser(userId) {
        find("deleteUser", userId);
        return users.delete(userId);
      },
      sendPasswordResetEmail: async (input) => !!find("sendPasswordResetEmail", input.userId),
      async unenrollMfa(input) {
        const { mfaFactorIds = [], ...user } = find("unenrollMfa", input.userId);
        if (!mfaFactorIds.includes(input.mfaFactorId)) {
          const code = "Some requested entity was not found";
          throw idpError("unenrollMfa", code, "user or factor not found");
        }
        const left = mfaFactorIds.filter((id) => id !== input.mfaFactorId);
        users.set(input.userId, { ...user, mfaFactorIds: left });
        return true;
      },
    };
  }

  return { client, stored, clear: () => namespaces.forEach((users) => users.clear()) };
}
