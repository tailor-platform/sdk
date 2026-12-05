---
"@tailor-platform/sdk": patch
---

`tailor query --engine gql` and `query()` from `@tailor-platform/sdk/cli` now report the GraphQL error message when the endpoint rejects a query with an error status, instead of only the status. For example, an introspection query on an application with `disableIntrospection: true` now fails with `GraphQL request failed: Invalid GraphQL request: introspection query is not allowed` rather than `GraphQL request failed: HTTP 403`.
