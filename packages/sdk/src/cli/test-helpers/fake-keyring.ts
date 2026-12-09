/** Passwords the fake keyring holds, keyed by `service:account`; emptied before each test. */
export const fakeKeyringPasswords = new Map<string, string>();

/**
 * In-memory stand-in for `@napi-rs/keyring`'s `Entry`, which `vitest.setup.ts` installs for every
 * unit test.
 */
export class Entry {
  readonly #key: string;

  constructor(service: string, account: string) {
    this.#key = `${service}:${account}`;
  }

  setPassword(password: string): void {
    fakeKeyringPasswords.set(this.#key, password);
  }

  getPassword(): string | null {
    return fakeKeyringPasswords.get(this.#key) ?? null;
  }

  deletePassword(): void {
    fakeKeyringPasswords.delete(this.#key);
  }
}
