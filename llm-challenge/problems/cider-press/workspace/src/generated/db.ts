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
  "press": {
    CreditEntry: {
      id: Generated<string>;
      growerId: string;
      source: "DELIVERY" | "VOUCHER";
      reference: string;
      millilitres: number;
      createdAt: Generated<Timestamp>;
      updatedAt: Generated<Timestamp>;
    }

    Delivery: {
      id: Generated<string>;
      growerId: string;
      ticket: string;
      variety: string;
      kilos: number;
      brix: string;
      grade: "DESSERT" | "CIDER" | "JUICE";
      deliveredAt: Timestamp;
      createdAt: Generated<Timestamp>;
      updatedAt: Generated<Timestamp>;
    }

    Draw: {
      id: Generated<string>;
      growerId: string;
      bottles: number;
      drawnAt: Timestamp;
      createdAt: Generated<Timestamp>;
      updatedAt: Generated<Timestamp>;
    }

    Grower: {
      id: Generated<string>;
      name: string;
      email: string;
      role: "OFFICE" | "GROWER";
      pressCredit: number;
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
