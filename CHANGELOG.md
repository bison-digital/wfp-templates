# Changelog

All notable changes to `@bison.digital/wfp-templates` are recorded here. This project follows
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

**At `0.x` the public API is not frozen.** A minor bump may change the published types or the tags the
library writes on scripts; a patch will not. The tags are part of the API: a platform's existing copies are
found by them.

## [0.3.0] - 2026-12-25

### Added

- `update` takes `secrets`, as `create` does, and sets them with its upload, so a script gets its new code and
  its new secrets as one version. Its other secrets stay; `deleteSecret` removes one.

## [0.2.0] - 2026-12-10

The first public release.

### Added

- `Template`: records a dispatch-namespace Worker that copies are made from, with every Durable Object class
  its deploys dropped or renamed.
- `PromotedScript`: holds a pinned build of another template until it's given a newer version, for release
  channels and chains such as `canary → beta → stable`.
- `ManageScripts` and `ManageScriptsHttp`: a binding for a platform Worker that creates, updates, moves, lists
  and deletes copies of its templates at runtime, over Alchemy's `WriteScripts` binding.
- The library's tags on a script: `wfp-templates:template:`, `wfp-templates:template-version:` and
  `wfp-templates:promoted-from:`. A caller's own tags can't start with `wfp-templates:` or `alchemy:`.
