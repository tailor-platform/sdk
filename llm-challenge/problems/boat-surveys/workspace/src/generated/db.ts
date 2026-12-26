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
  "survey": {
    Broker: {
      id: Generated<string>;
      name: string;
      createdAt: Generated<Timestamp>;
      updatedAt: Generated<Timestamp>;
    }

    Document: {
      id: Generated<string>;
      surveyId: string;
      kind: "PHOTO" | "PLAN" | "WORKING" | "REPORT";
      name: string;
      contentType: string;
      content: string | null;
      createdAt: Generated<Timestamp>;
      updatedAt: Generated<Timestamp>;
    }

    Finding: {
      id: Generated<string>;
      surveyId: string;
      place: string;
      remark: string;
      grade: "A" | "B" | "C";
      createdAt: Generated<Timestamp>;
      updatedAt: Generated<Timestamp>;
    }

    Survey: {
      id: Generated<string>;
      boat: string;
      brokerId: string;
      status: Generated<"OPEN" | "ISSUED">;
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
