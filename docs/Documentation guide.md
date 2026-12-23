Eye follows [Software project documentation in the AI era](https://wiki.g15e.com/pages/Software%20project%20documentation%20in%20the%20AI%20era.txt). People and agents share the same entry point, topic pages and source references.

## Structure

README links to AGENTS. Keep only essential contracts and a short topic map in AGENTS. Link each new page from the entry point or a related topic. Describe what the link contains and avoid circular navigation.

Write in English. Use sentence case for filenames directly under `docs/`. The filename is the title. Start with a summary paragraph and use level-two headings for sections. Keep each rule and its rationale in one place. Pin historical measurements to the tested revision.

Two standalone READMEs travel with their tools. The installation README is copied into host projects by `eye init`. The maintenance README accompanies the legacy Catalog job.

## Source references

Use inline links with relative paths. Wrap spaces in angle brackets, as in `[Site integration](<Site integration.md>)`. Link directly to a definition such as [createEye](../src/client.ts#createEye) or a public member such as [ExperimentState.updateSettings](../src/runtime/experiment-state.ts#ExperimentState.updateSettings). The checker validates the symbol even when the viewer opens only the file.

TypeScript declarations and JSDoc own SDK signatures, defaults, units and failure semantics. [Site integration](<Site integration.md>) explains call order. Executable examples live in `examples/`.

## Generation and checks

```sh
npm run build
npm run docs:check
awiki lint -root docs/
```

Run both checks after documentation changes and resolve their findings. The build supplies package imports on a fresh checkout. `docs:check` validates the entry graph, topic structure, relative paths, heading fragments, TypeScript references and API descriptions. It builds API pages in memory. External URLs are outside this check. awiki checks connectivity within `docs/`.

`npm run docs:api` writes the SDK and type references to the ignored `report/api/` directory for local reading. The generator uses the TypeScript 6 compiler API through `typescript-docs`. Product compilation uses TypeScript 7.
