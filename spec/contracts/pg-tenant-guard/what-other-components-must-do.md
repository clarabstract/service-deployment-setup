## What other components must do

- **service-deployment-setup:** revoke `TEMPORARY` on the database
  from `PUBLIC`, and give the service login no `CREATE` on the
  database or any schema and no `TRUNCATE`, or startup is refused.
- **graphql-command-runner:** pass the service's schemas as
  `TenantScope.schemas`, `readOnly` for queries, and run
  `assertTenantWall` before serving, plus R2.

