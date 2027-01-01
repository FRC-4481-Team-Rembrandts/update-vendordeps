# Update WPILib vendor dependencies

This GitHub Action checks the WPILib vendor manifests on your repository's default branch. For each newer version, it opens a pull request titled `Name: old-version -> new-version` from the branch `vendordep/Name`. It reuses that pull request when another update is available. Spaces and other unsupported characters in dependency names become hyphens in branch names.

The action commits the complete JSON published at the installed manifest's `jsonUrl`, preserving dependency declarations and other vendor fields. If the published `fileName` differs from the checked-in filename, the action renames the file in the same commit. Manifests without a `jsonUrl` are skipped. Version comparison handles numeric release components, prereleases such as `beta-2` and `beta-10`, and ignores build metadata after `+`.

## Usage

Add a workflow like this to `.github/workflows/update-vendordeps.yml` in your robot project.

```yaml
name: Update WPILib vendor dependencies

on:
  schedule:
    - cron: '17 6 * * 1'
  workflow_dispatch:

permissions:
  contents: write
  pull-requests: write

concurrency:
  group: wpilib-vendordep-updates

jobs:
  update:
    runs-on: ubuntu-latest
    steps:
      - uses: FRC-4481-Team-Rembrandts/update-vendordeps@main
        with:
          vendordep-directory: ./vendordeps
          labels: dependencies
```

In the consuming repository, enable **Allow GitHub Actions to create and approve pull requests** under **Settings → Actions → General** to use the default token. Alternatively, pass a GitHub App installation token or fine-grained personal access token with write access to contents and pull requests. [GitHub Actions repository settings](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/enabling-features-for-your-repository/managing-github-actions-settings-for-a-repository#preventing-github-actions-from-creating-or-approving-pull-requests)

The action works directly against the default branch through GitHub's API. Keep the `vendordep/` branches for automated updates, since the action rebuilds their file contents from the default branch and the latest manifest when refreshing a pull request.

| Input | Default | Description |
| --- | --- | --- |
| `vendordep-directory` | `./vendordep` | Repository-relative directory containing the JSON files. Use `./vendordeps` for the standard WPILib directory shown above. |
| `labels` | Empty | Comma- or newline-separated names of existing repository labels to add to update pull requests. |
| `token` | `${{ github.token }}` | GitHub token for the consuming repository. |

## Scheduled run overhead

GitHub Actions runs this action directly with its Node.js 24 runtime. It uses built-in HTTP and JSON support, so the workflow needs no runtime setup step, package installation, container, or repository checkout. [GitHub custom action types](https://docs.github.com/en/actions/concepts/workflows-and-actions/custom-actions)

The action reads checked-in manifests and contacts vendor endpoints in batches of up to four concurrent requests. It looks up pull requests only for dependencies with a newer version and processes branch and pull request writes one dependency at a time.
