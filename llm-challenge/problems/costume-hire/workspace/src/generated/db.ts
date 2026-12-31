import {
  createGetDB,
  type Generated,
  type Timestamp,
  type NamespaceDB,
  type NamespaceInsertable,
  type NamespaceSelectable,
  type NamespaceTable,
  type NamespaceTableName,
  type NamespaceTransaction,
  type NamespaceUpdateable,
} from "@tailor-platform/sdk/kysely";

export interface Namespace {
  "wardrobe": {
    Agreement: {
      id: Generated<string>;
      customer: string;
      discount: number;
      createdAt: Generated<Timestamp>;
      updatedAt: Generated<Timestamp>;
    }

    Branch: {
      id: Generated<string>;
      name: string;
      createdAt: Generated<Timestamp>;
      updatedAt: Generated<Timestamp>;
    }

    Costume: {
      id: Generated<string>;
      code: string;
      title: string;
      branchId: string;
      dayRate: string;
      condition: Generated<"READY" | "CLEANING" | "REPAIR">;
      note: string | null;
      createdAt: Generated<Timestamp>;
      updatedAt: Generated<Timestamp>;
    }

    Hire: {
      id: Generated<string>;
      costumeId: string;
      branchId: string;
      customer: string;
      fromDate: Timestamp;
      toDate: Timestamp;
      status: Generated<"BOOKED" | "OUT" | "BACK">;
      createdAt: Generated<Timestamp>;
      updatedAt: Generated<Timestamp>;
    }
  }
}

export const getDB = createGetDB<Namespace>();

export type DB<N extends keyof Namespace = keyof Namespace> = NamespaceDB<Namespace, N>;

export type Transaction<K extends keyof Namespace | DB = keyof Namespace> =
  NamespaceTransaction<Namespace, K>;

type TableName = NamespaceTableName<Namespace>;
export type Table<T extends TableName> = NamespaceTable<Namespace, T>;

export type Insertable<T extends TableName> = NamespaceInsertable<Namespace, T>;
export type Selectable<T extends TableName> = NamespaceSelectable<Namespace, T>;
export type Updateable<T extends TableName> = NamespaceUpdateable<Namespace, T>;
