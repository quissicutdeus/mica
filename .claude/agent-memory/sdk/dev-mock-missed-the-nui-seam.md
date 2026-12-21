---
name: dev-mock-missed-the-nui-seam
description:
  installAddonMock replaced only the `service` facet, so createCrudStore's
  fetchNui path went unmocked in `pnpm dev` from MICA-313 to MICA-398
metadata:
  type: project
---

# The dev mock missed the NUI seam

`createCrudStore` and `createPagedStore` reach an add-on's server half through
`sdk/nui/transport`'s `fetchNui`. In a frame, that becomes
`remoteCall('service', ...)` straight onto the wire. It never asks the facet
registry. `installAddonMock` (MICA-311) replaced only `facets.service` and
`facets.appEvents`. So once MICA-313 moved the template's note list onto
`createCrudStore`, `pnpm dev` stopped answering the list from `src/mock.ts`.
Nothing noticed: the e2e dev-addon fixture calls `useService`, which is mocked.
MICA-398's packed template unit test found it on its first run. `devMock` now
also registers a NUI transport that answers a generic service call for a mocked
id, and `mountAddon.test.ts` pins it.

**Why:** two routes reach the same wire, and a stand-in that covers only one
looks complete as long as nothing tests the other.

**How to apply:** when you stand anything in for the shell (a mock, a test
host), cover the facet registry and the `nui/transport` seam both. When you give
the template a new store factory, check that `pnpm test` in
`packedTemplate.test.ts` exercises it. Related:
[[errors-across-the-iframe-wall]], [[linked-template-hides-node-modules-traps]].
