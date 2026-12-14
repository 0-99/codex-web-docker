import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";

// Look at the actual request alternatives. Searching the serialized schema
// could match an obsolete method name retained only in a description.
export async function checkCliContracts(directory) {
  const schema = async (name) =>
    JSON.parse(await fs.readFile(path.join(directory, name + ".json"), "utf8"));
  const client = await schema("ClientRequest");
  const server = await schema("ServerRequest");
  function params(root, method) {
    const request = root.oneOf.find((entry) =>
      entry.properties?.method?.enum?.includes(method),
    );
    assert.ok(request, `missing CLI method: ${method}`);
    const field = request.properties.params;
    const ref = field.$ref ?? field.anyOf?.find((v) => v.$ref)?.$ref;
    assert.ok(ref, `missing parameter schema: ${method}`);
    const name = ref.split("/").at(-1);
    return root.definitions[name].properties;
  }
  assert.ok(params(client, "remoteControl/enable").ephemeral);
  assert.ok(params(client, "remoteControl/pairing/start").manualCode);
  assert.ok(params(client, "thread/resume").threadId);
  const input = params(client, "turn/start").input.items.$ref.split("/").at(-1);
  const variants = client.definitions[input].oneOf;
  const local = variants.find((v) =>
    v.properties.type.enum.includes("localImage"),
  );
  assert.equal(local?.properties.path.type, "string", "local image path");
  const image = variants.find((v) => v.properties.type.enum.includes("image"));
  assert.ok(
    image?.properties.url || image?.anyOf?.some((v) => v.properties.url),
    "image URL",
  );

  const approval = params(server, "item/commandExecution/requestApproval");
  for (const field of ["threadId", "turnId", "itemId", "command", "cwd"])
    assert.ok(approval[field], `missing approval field: ${field}`);
  const response = await schema("CommandExecutionRequestApprovalResponse");
  const decision = response.properties.decision.$ref.split("/").at(-1);
  const choices = response.definitions[decision].oneOf.flatMap(
    (v) => v.enum ?? [],
  );
  for (const value of ["accept", "decline"])
    assert.ok(choices.includes(value), `missing approval decision: ${value}`);
}
