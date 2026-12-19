# ChronoAIProject/nyx-assistant-sdk tool guide

[简体中文](USAGE.md)

Find components, repositories and examples in the [Chrono Harness project index](https://github.com/chrono-harness/chrono-harness-main).

Develop on `dev` and publish stable releases from `main`. Selected components: `cache`, `ci`, `diagnostics`, `distribution`, `harness`, `host-bootstrap`, `host-release`, `inputs`, `instructions`, `judge-ci`, `judge-cost`, `judge-filemap`, `judge-mixed`, `judge-projects`, `registration`, `judge-routes`, `judge-workflow`, `pr`, `test-git`, `worktree`, `verus`.

[Contribution guidelines](https://github.com/chrono-harness/chrono-harness-instructions/blob/dev/docs/contributing.md)


On first checkout, run `mise trust` and `mise run harness-setup`. The default installation policy is `stable`. The [pinned recipe](../.config/mise/conf.d/chrono-harness.toml) lists the fixed versions. Set individual commands to stable, preview or an exact tag in the Copier answer `tool_versions`. To override the selection once, run `CHRONO_TOOL_CHANNEL=preview mise run harness-setup`. You can also use `stable` or an exact `v` tag. Run setup without the override to restore your saved choices. CI uses the same settings via `sh .chrono-harness/install-tools.sh` on branches, tags and detached commits.



When setup needs GitHub release metadata, it uses the supplied CI credentials or your existing `gh` login for github.com. Check it with `gh auth status --hostname github.com`. Without credentials, public queries share GitHub's anonymous rate limit. Keep tokens out of template answers and version files.


Refresh the root guide with `mise run harness-setup`. In `.chrono-harness/rules.json`, select `all` with optional `exclude`, `only` with `include`, or `off` to disable inheritance.







To check a specific PR on GitHub, run `mise exec -- chrono-pr pr-status --pr NUMBER --head-sha SHA`. PR commands include a short local reminder on stderr when relevant.



To change language in a clean checkout, run the command below and select English or Simplified Chinese. Commit the generated files and answers together.

```sh
uvx --from copier==9.19.1 copier update --vcs-ref :current: --answers-file .chrono-harness/template-answers.yml --skip-answered --ask language
```


## When Verus starts but Z3 does not

The template supports the Z3 solver bundled with the pinned Verus package. `verus --version` can succeed even when the system cannot load Z3. On Linux x86_64, the Z3 shipped with Verus `0.2026.12.06.d8ac11a` needs glibc and libstdc++ providing `GLIBC_2.38` and `GLIBCXX_3.4.32`, respectively. Check the runtime on both your machine and the CI runner.

Read the original `stderr` from your project's failed Verus operation. If the loader reports missing libraries for Z3, use a compatible OS image with those libraries. The template has no custom solver path option. Keep environment isolation and the pinned package intact.

Rerun the same check on the same source and confirm that the proof actually ran, succeeded and verified the expected items. A skipped operation or zero verified items cannot confirm recovery.



