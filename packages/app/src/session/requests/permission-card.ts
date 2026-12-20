import type { PermissionRequest } from "@opencode/client/promise"
import { getFilename } from "@opencode/util/path"
import type { useLanguage } from "@/runtime/i18n/language"
import { needsOwnApproval, secretFile } from "./session-request-tree"

type Translate = ReturnType<typeof useLanguage>["t"]

const icons = {
  write: "pencil-line",
  read: "lock",
  shell: "outline-console",
  preview: "outline-globe",
  browser: "outline-globe",
  desktop: "monitor",
  app_starter: "edit",
} as const

const text = (value: unknown) => (typeof value === "string" && value.trim() ? value : undefined)

const record = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}

/**
 * What an approval card says, like ChatGPT's: what kind of step it is, one question a person can
 * answer, why, and the exact command or file underneath.
 */
export function permissionCard(request: PermissionRequest, t: Translate) {
  const operation = record(request.metadata?.operation)
  const resource = request.resources.join("\n")
  const path = text(operation.path) ?? resource
  const file = getFilename(path) || path
  const reason = text(operation.reason)

  if (request.action === "write") {
    return {
      icon: icons.write,
      kind: t("permission.kind.write"),
      title: t(request.metadata?.creates === true ? "permission.ask.create" : "permission.ask.write", { file }),
      detail: undefined,
      code: path === file ? undefined : path,
    }
  }

  if (request.action === "read")
    return {
      icon: icons.read,
      kind: t("permission.kind.read"),
      title: t("permission.ask.read", { file }),
      detail: undefined,
      code: path === file ? undefined : path,
    }

  if (request.action === "shell" || request.action === "preview")
    return {
      icon: icons[request.action],
      kind: t(`permission.kind.${request.action}`),
      title: t(`permission.ask.${request.action}`),
      detail: reason,
      code: resource,
    }

  if (request.action === "app_starter")
    return {
      icon: icons.app_starter,
      kind: t("permission.kind.app_starter"),
      title: t("permission.ask.app_starter", { name: text(operation.name) ?? "" }),
      detail: t("permission.ask.app_starter.detail"),
      code: undefined,
    }

  if (request.action === "browser")
    return {
      icon: icons.browser,
      kind: t("permission.kind.browser"),
      title: t("permission.ask.browser", { site: text(operation.site) ?? resource }),
      detail: t("settings.permissions.tool.browser.description"),
      code: undefined,
    }

  if (request.action === "desktop")
    return {
      icon: icons.desktop,
      kind: t("permission.kind.desktop"),
      title: t("permission.ask.desktop"),
      detail: t("settings.permissions.tool.desktop.description"),
      code: resource,
    }

  if (request.action === "mcp") {
    // The engine writes "Server: tool", then the arguments it will send.
    const [tool, ...values] = resource.split("\n")

    return {
      icon: "warning" as const,
      kind: t("permission.kind.mcp"),
      title: t("permission.ask.mcp", { tool }),
      detail: undefined,
      code: values.join("\n").replace(/^\{\}$/, "") || undefined,
    }
  }

  const given = { ...record(operation.arguments), ...record(operation.request) }

  return {
    icon: "warning" as const,
    kind: t("notification.permission.title"),
    title: t("permission.ask.other"),
    detail: undefined,
    code: text(given.title) ?? (readable(given) || resource),
  }
}

/** The words on "Allow in this chat", or nothing when each of these needs its own yes. */
export function permissionAlways(request: PermissionRequest, t: Translate) {
  const rule = request.save?.[0]

  if (!rule || needsOwnApproval(request)) return

  if (request.action === "write") return t("permission.always.write")

  if (request.action !== "shell" && request.action !== "preview") return t("permission.always")

  return rule.length <= 24 ? t("permission.always.command", { command: rule }) : t("permission.always.exact")
}

/** Allowing a site covers the whole chat, so its button doesn't say "once". */
export function permissionOnce(request: PermissionRequest, t: Translate) {
  return t(request.action === "browser" && !secretFile(request) ? "permission.allow" : "ui.permission.allowOnce")
}

function readable(values: Record<string, unknown>) {
  return Object.entries(values)
    .map(([key, value]) => `${key}: ${typeof value === "string" ? value : JSON.stringify(value)}`)
    .join("\n")
}
