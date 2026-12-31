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
  "office": {
    ApprovalRule: {
      id: Generated<string>;
      lidoId: string;
      step: number;
      fromAmount: number;
      approverId: string;
      createdAt: Generated<Timestamp>;
      updatedAt: Generated<Timestamp>;
    }

    Lido: {
      id: Generated<string>;
      name: string;
      createdAt: Generated<Timestamp>;
      updatedAt: Generated<Timestamp>;
    }

    Message: {
      id: Generated<string>;
      personId: string;
      purchaseId: string;
      kind: "TO_DECIDE" | "DECIDED";
      createdAt: Generated<Timestamp>;
      updatedAt: Generated<Timestamp>;
    }

    Person: {
      id: Generated<string>;
      name: string;
      director: Generated<boolean>;
      away: Generated<boolean>;
      deputyId: string | null;
      createdAt: Generated<Timestamp>;
      updatedAt: Generated<Timestamp>;
    }

    Purchase: {
      id: Generated<string>;
      lidoId: string;
      requestedById: string;
      item: string;
      amount: number;
      status: Generated<"WAITING" | "APPROVED" | "REJECTED">;
      comment: string | null;
      executionId: string | null;
      createdAt: Generated<Timestamp>;
      updatedAt: Generated<Timestamp>;
    }

    PurchaseOrder: {
      id: Generated<string>;
      number: number;
      purchaseId: string;
      amount: number;
      deliveredAt: Timestamp | null;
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
