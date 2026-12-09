// Optional features. This build has none.
export function preloadAddon(_pathname: string): Promise<void> | undefined {
  return undefined
}

export function addonRoutes() {
  return null
}

/** The sidebar entries for add-ons, with their commands. */
export function AddonSidebarButtons(_props: { row: string }) {
  return null
}

/** Settings rows that turn add-ons on, for builds that include them. */
export function AddonSettingsRows() {
  return null
}
