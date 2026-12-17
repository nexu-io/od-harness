# OpenAPI compatibility gate

`od-harness openapi-compat` compares OpenAPI 3.x JSON or YAML specifications in the working tree against a base Git commit to catch cross-version (`N <-> N-1`) compatibility breaks and rollout-order risks.

```sh
od-harness openapi-compat --base origin/main
od-harness openapi-compat --merge-base origin/main
od-harness openapi-compat --base origin/main --spec services/api/openapi.json
od-harness openapi-compat --base origin/main --mode shadow --format json
```

A Git error reading the base configuration or a spec exits 2, including in shadow mode. Only a path absent from the base tree qualifies as a new spec. Standalone `--base` compares directly with the selected commit. Verify and `--merge-base origin/main` use the merge base, which can be `HEAD` on a release tag already on main or a manual check at its tip. CI rejects self-references such as `HEAD` or `@` with either flag. On GitHub Actions branch pushes, use the [event’s previous tip](verify.md#choosing-a-base-in-ci).

## What it checks

- **Backward compatibility (breaking for older clients and external callers)** — fails in `enforce` mode:
  - removing an OpenAPI spec from disk or from `openapiCompat.specs`, or removing a path, HTTP operation, `requestBody`, media type, or `2xx`/`2XX` response status or response schema;
  - adding a required parameter, required `requestBody`, or required request body property, or changing an optional one to required;
  - removing a request enum value, narrowing an open request field to a closed enum (including via OpenAPI 3.1 `$ref` sibling keywords), dropping a branch from a request `oneOf`/`anyOf` union, changing a request/response type incompatibly (including unconstrained vs `null`-only), changing a request field from nullable to non-nullable, or changing a response field from non-nullable to nullable;
  - adding or tightening effective request bounds (`minLength`, `maxLength`, `minimum`, `maximum`, `exclusiveMinimum`, `exclusiveMaximum`, `minItems`, `maxItems`, `pattern`, including through `allOf`) or disallowing `additionalProperties`;
  - removing a `2xx`/`2XX` response property or changing a required response property to optional;
  - introducing or changing unresolved/external `$ref` targets or complex schema compositions (`not`, `if`/`then`/`else`, non-scalar unions) that offline comparison cannot prove compatible. Unchanged external `$ref` targets are left alone.
- **Forward rollout and rollback sensitivity (advisory only)** — always reported as `notice` (exit 0):
  - adding a new path, HTTP operation, or optional request parameter;
  - adding a new request enum value (requires deploying the server before clients send the value, and ensuring rollback tolerance);
  - adding a new 2xx response enum value (verify existing clients tolerate unknown enum values).
- **Open-enum fields (optional rule)** — when `openEnumFields` is configured, flags closed `enum` constraints on matching non-core request parameters or body fields so auxiliary metadata cannot break primary workflows on drift or rollback.

For a success response, an explicit status such as `200` takes precedence over `2XX`. The gate compares the effective responses on both sides, including a new explicit status that overrides a previous fallback.

Schema comparisons follow local references only. Constraints beside a schema `$ref` apply in OpenAPI 3.1 and are ignored in 3.0. The gate checks constraints outside `oneOf` and `anyOf` as well as their branches. Changes to overlapping `oneOf` branches, complex unions, or schemas beyond the 12-level comparison limit can produce `unsupported-schema-comparison` for manual review.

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

- `specs`: list of repository-relative OpenAPI 3.x JSON or YAML paths (string shorthands or objects with `id`, `path`, `mode`, `openEnumFields`). Unknown keys in `openapiCompat` or spec entries and empty spec selections fail with exit code `2`. Removing a previously configured spec from `openapiCompat.specs` is reported as a compatibility error unless the file was renamed via Git to a retained path.
- `mode`: `"enforce"` (default) fails on backward-incompatible changes and closed enums on `openEnumFields`; `"shadow"` downgrades all findings to `notice` (exit 0) for rollout observation.
- `openEnumFields`: optional case-insensitive field name patterns supporting `*` and `?` wildcards. Checked even when a configured spec is byte-identical to the base commit so policy additions take effect immediately.
- CLI flags `--spec <path>` (repeatable) and `--mode enforce|shadow` select or override targets for that run; selecting a configured path with `--spec` preserves its per-spec `id`, `mode` (unless `--mode` is passed) and `openEnumFields`.

## CI and verify integration

- **With `od-harness verify`**: set `"verify": { "openapiCompat": true }` in `.harness/config.json`.
- **With `gates.yml` (legacy mode)**: set `openapi-compat: true` (defaults to `false` in `v1`).

## Exit codes

- `0`: no blocking violations (advisory notices or `shadow` mode findings may still be printed).
- `1`: one or more blocking violations in `enforce` mode.
- `2`: invalid usage, invalid `.harness/config.json`, unresolvable Git ref, or unreadable/invalid OpenAPI document.
