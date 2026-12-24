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
  "shop": {
    Customer: {
      id: Generated<string>;
      name: string;
      email: string;
      createdAt: Generated<Timestamp>;
      updatedAt: Generated<Timestamp>;
    }

    Message: {
      id: Generated<string>;
      repairId: string;
      kind: "QUOTE" | "PARTS_ORDERED" | "READY";
      createdAt: Generated<Timestamp>;
      updatedAt: Generated<Timestamp>;
    }

    Repair: {
      id: Generated<string>;
      customerId: string;
      instrument: string;
      partCode: string;
      quantity: number;
      status: Generated<"NEW" | "QUOTED" | "DECLINED" | "PARTS_ORDERED" | "DONE">;
      quote: string | null;
      answerBy: Timestamp | null;
      note: string | null;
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
