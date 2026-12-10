# Releasing

One version must point at the same commit in four places: the commit on `main`,
the `v<version>` tag, the npm version, and the GitHub Release. Never leave a
tag pushed with the version unpublished.

## Order

1. Bump `version` in `package.json`, commit it, and push `main`.
2. Publish `@fuyu1993/dsh-cloud-sync@<version>` to npm — either let the
   `publish` workflow do it by pushing the tag (step 3), or publish locally
   with `npm publish --access public` after `npm login --registry=https://registry.npmjs.org/`.
   The workflow needs either this repository registered as the package's
   Trusted Publisher on npmjs, or the `NPM_TOKEN` repository secret, and then
   the repository variable `NPM_PUBLISH_ENABLED=true`. Until both exist it skips
   its publish step, so a tag never fails for missing credentials.
3. Tag and push the tag: `git tag -a v<version> -m "v<version>" && git push origin v<version>`.
   When the workflow owns publishing, this step must come before the version
   exists on the registry; when publishing locally, it comes after. The workflow
   skips a version the registry already has, so re-pushing a tag is a no-op
   rather than a failed run.
4. Create the GitHub Release for that tag with the same version in its title.

Check before finishing: `npm view @fuyu1993/dsh-cloud-sync version`, the tag on
GitHub, and the Release all report the same version, and `git status` is clean.

## Tests

`node --test` runs the whole suite without network access; it starts a local
GitHub-shaped server for the end-to-end case.
