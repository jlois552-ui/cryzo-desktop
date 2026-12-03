import { expect, test } from "bun:test"
import { parseInstallLink } from "./mcp-links"

const config = (value: unknown) => encodeURIComponent(btoa(JSON.stringify(value)))

test("install links carry a server's mcp.json entry, from Cryzo or Cursor", () => {
  expect(
    parseInstallLink(`cryzo://mcp/install?name=Docs&config=${config({ url: "https://example.com/mcp" })}`),
  ).toEqual({ name: "Docs", url: "https://example.com/mcp" })
  expect(
    parseInstallLink(
      `cursor://anysphere.cursor-deeplink/mcp/install?name=tool&config=${config({ command: "npx", args: ["-y", "tool"], env: { KEY: "x" } })}`,
    ),
  ).toEqual({ name: "tool", command: "npx", args: ["-y", "tool"], env: { KEY: "x" } })
})

test("install links without exactly one of url or command, or with bad data, are refused", () => {
  expect(parseInstallLink(`cryzo://mcp/install?name=x&config=${config({})}`)).toBeUndefined()
  expect(parseInstallLink(`cryzo://mcp/install?name=x&config=${config({ url: "a", command: "b" })}`)).toBeUndefined()
  expect(parseInstallLink("cryzo://mcp/install?name=x&config=not-base64!")).toBeUndefined()
  expect(parseInstallLink(`https://example.com/mcp/install?name=x&config=${config({ url: "a" })}`)).toBeUndefined()
  expect(parseInstallLink(`cryzo://mcp/install?config=${config({ url: "a" })}`)).toBeUndefined()
})
