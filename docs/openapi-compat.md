# OpenAPI compatibility gate

`od-harness openapi-compat` compares OpenAPI 3.x JSON or YAML specifications in the working tree against a base Git commit to catch cross-version (`N <-> N-1`) compatibility breaks and rollout-order risks.

```sh
od-harness openapi-compat --base origin/main
od-harness openapi-compat --merge-base origin/main
od-harness openapi-compat --base origin/main --spec services/api/openapi.json
od-harness openapi-compat --base origin/main --mode shadow --format json
```

## What it checks

- **Backward compatibility (breaking for older clients and external callers)** — fails in `enforce` mode:
  - removing an entire OpenAPI spec, path, HTTP operation, request media type, or 2xx response status/media type;
  - adding a required parameter, required `requestBody`, or required request body property, or changing an optional one to required;
  - removing a request enum value, narrowing an open request field to a closed enum, changing a request/response type incompatibly, changing a request field from nullable to non-nullable, or changing a response field from non-nullable to nullable;
  - tightening request bounds (`minLength`, `maxLength`, `minimum`, `maximum`) or disallowing `additionalProperties`;
  - removing a 2xx response property or changing a required response property to optional.
- **Forward rollout and rollback sensitivity (advisory only)** — always reported as `notice` (exit 0):
  - adding a new path, HTTP operation, or optional request parameter;
  - adding a new request enum value (requires deploying the server before clients send the value, and ensuring rollback tolerance);
  - adding a new 2xx response enum value (verify existing clients tolerate unknown enum values).
- **Open-enum fields (optional rule)** — when `openEnumFields` is configured, flags closed `enum` constraints on matching non-core request parameters or body fields so auxiliary metadata cannot break primary workflows on drift or rollback.

## Configuration

Add an `openapiCompat` section to `.harness/config.json`:

```json
{
  "openapiCompat": {
    "mode": "enforce",
    "openEnumFields": ["utm_*", "source"],
    "specs": [
      {
        "id": "api",
        "path": "services/api/openapi.json"
      },
      {
        "id": "gateway",
        "path": "services/gateway/openapi.yaml",
        "mode": "shadow",
        "openEnumFields": ["campaign", "utm_*"]
      }
    ]
  },
  "verify": {
    "openapiCompat": true
  }
}
```

- `specs`: list of repository-relative OpenAPI 3.x JSON or YAML paths (string shorthands or objects with `id`, `path`, `mode`, `openEnumFields`). Git renames are followed automatically.
- `mode`: `"enforce"` (default) fails on backward-incompatible changes and closed enums on `openEnumFields`; `"shadow"` downgrades all findings to `notice` (exit 0) for rollout observation.
- `openEnumFields`: optional case-insensitive field name patterns supporting `*` and `?` wildcards.
- CLI flags `--spec <path>` (repeatable) and `--mode enforce|shadow` override the corresponding `.harness/config.json` values for that run.

## CI and verify integration

- **With `od-harness verify`**: set `"verify": { "openapiCompat": true }` in `.harness/config.json`.
- **With `gates.yml` (legacy mode)**: set `openapi-compat: true` (defaults to `false` in `v1`).

## Exit codes

- `0`: no blocking violations (advisory notices or `shadow` mode findings may still be printed).
- `1`: one or more blocking violations in `enforce` mode.
- `2`: invalid usage, invalid `.harness/config.json`, unresolvable Git ref, or unreadable/invalid OpenAPI document.
