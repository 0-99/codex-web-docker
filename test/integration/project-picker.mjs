import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import ts from "typescript";
import { until } from "./support.mjs";

// Reproduce the old browser behavior without replacing the Desktop UI, its
// filesystem RPCs, or the Docker image. Remove only the newly handled picker
// message from the shipped preload, leaving the original native fallback.
export function withoutProjectPickerHandler(source) {
  const file = ts.createSourceFile(
    "preload.js",
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.JS,
  );
  const matches = [];
  function visit(node) {
    if (
      ts.isIfStatement(node) &&
      node.expression
        .getText(file)
        .includes("electron-pick-workspace-root-option")
    ) {
      matches.push(node);
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  assert.equal(
    matches.length,
    1,
    "Locate exactly one shipped folder-picker IPC handler",
  );
  const handler = matches[0];
  assert.equal(handler.elseStatement, undefined);
  assert.match(
    handler.thenStatement.getText(file),
    /workspace-root-option-picked/,
  );
  const result =
    source.slice(0, handler.getStart(file)) + source.slice(handler.end);
  assert.equal(
    ts.createSourceFile(
      "control.js",
      result,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.JS,
    ).parseDiagnostics.length,
    0,
  );
  return result;
}

async function openProjectDialog(page, base, dismissDialogs) {
  await page.goto(base);
  await dismissDialogs(page);
  await page
    .getByRole("button", { name: /^(Choose project|Change project:)/ })
    .first()
    .click();
  const dialog = page.getByRole("dialog", {
    name: "Create project",
    exact: true,
  });
  const newProject = page
    .getByText("New project", { exact: true })
    .filter({ visible: true })
    .first();
  // With no existing projects Desktop can open the form directly; otherwise
  // the project selector exposes its ordinary New project menu action.
  await until(
    async () => (await dialog.isVisible()) || (await newProject.isVisible()),
    "project creation form or New project action",
  );
  if (!(await dialog.isVisible())) await newProject.click();
  await dialog.waitFor();
  await dialog
    .getByRole("textbox", { name: "Project name", exact: true })
    .fill("CI folder-picker regression");
  return dialog;
}

async function openFolderPicker(page, projectDialog) {
  await projectDialog.getByRole("button", { name: "Add", exact: true }).click();
  const picker = page.getByRole("dialog", {
    name: "Select folder",
    exact: true,
  });
  try {
    await picker.waitFor({ timeout: 8_000 });
  } catch (cause) {
    const error = new Error(
      "Issue #22: Add did not open the browser folder picker",
      { cause },
    );
    error.code = "ERR_PROJECT_FOLDER_PICKER_MISSING";
    throw error;
  }
  return picker;
}

async function preserveDraft(projectDialog) {
  assert.equal(
    await projectDialog.isVisible(),
    true,
    "The project form must remain open",
  );
  assert.equal(
    await projectDialog
      .getByRole("textbox", { name: "Project name", exact: true })
      .inputValue(),
    "CI folder-picker regression",
  );
}

async function diagnostics(page, label) {
  const directory = path.resolve("scratch/integration-results");
  await fs.mkdir(directory, { recursive: true });
  await page.screenshot({
    path: path.join(directory, `project-picker-${label}.png`),
    fullPage: true,
  });
  await fs.writeFile(
    path.join(directory, `project-picker-${label}.html`),
    await page.content(),
  );
}

export async function verifyProjectFolderPicker(
  t,
  page,
  base,
  workspace,
  dismissDialogs,
) {
  // The picker starts at the Web container's home. Navigate real server-side
  // directories to a unique folder shared with the CLI, including one nested
  // level so selecting a row and entering a directory are tested separately.
  const leafName = "ci-picker-selected";
  await fs.mkdir(path.join(workspace, "ci-picker-parent", leafName), {
    recursive: true,
  });
  const expectedPath = `/home/node/Documents/Codex/ci-picker-parent/${leafName}`;
  await t.test(
    "issue #22: New Project folder selection, cancellation and modal focus",
    async () => {
      try {
        const project = await openProjectDialog(page, base, dismissDialogs);
        let picker = await openFolderPicker(page, project);
        await picker
          .getByRole("button", { name: "Cancel", exact: true })
          .click();
        await picker.waitFor({ state: "hidden" });
        await preserveDraft(project);

        picker = await openFolderPicker(page, project);
        await page.keyboard.press("Escape");
        await picker.waitFor({ state: "hidden" });
        await preserveDraft(project);

        picker = await openFolderPicker(page, project);
        for (const name of ["Documents", "Codex", "ci-picker-parent"]) {
          await picker.getByRole("button", { name, exact: true }).dblclick();
        }
        await picker
          .getByRole("button", { name: leafName, exact: true })
          .click();
        assert.equal(
          await picker
            .getByRole("textbox", { name: "Selected folder path", exact: true })
            .inputValue(),
          expectedPath,
        );
        await picker
          .getByRole("button", { name: "Select folder", exact: true })
          .click();
        await picker.waitFor({ state: "hidden" });
        await preserveDraft(project);
        await project.getByText(leafName, { exact: true }).waitFor();
        assert.equal(
          await project
            .getByRole("button", { name: "Create project", exact: true })
            .isEnabled(),
          true,
        );
        await project
          .getByRole("button", { name: "Cancel", exact: true })
          .click();
      } catch (error) {
        await diagnostics(page, "fixed").catch(() => {});
        throw error;
      }
    },
  );

  await t.test(
    "issue #22 control: the same Add action fails without the upstream IPC handler",
    async () => {
      const control = await page.context().newPage();
      let mutated = 0;
      try {
        await control.route("**/assets/preload.js", async (route) => {
          const response = await route.fetch();
          const body = withoutProjectPickerHandler(await response.text());
          mutated++;
          await route.fulfill({ response, body });
        });
        const project = await openProjectDialog(control, base, dismissDialogs);
        assert.equal(
          mutated,
          1,
          "The control must load the shipped preload with only its picker handler removed",
        );
        await assert.rejects(
          () => openFolderPicker(control, project),
          (error) => error.code === "ERR_PROJECT_FOLDER_PICKER_MISSING",
        );
        await preserveDraft(project);
        assert.equal(
          await project.getByText(leafName, { exact: true }).count(),
          0,
          "The unhandled Add action must not add a source folder",
        );
      } catch (error) {
        await diagnostics(control, "control").catch(() => {});
        throw error;
      } finally {
        await control.close();
      }
    },
  );
}
