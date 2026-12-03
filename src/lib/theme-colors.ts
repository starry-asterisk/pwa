// Match the workspace background (--page) in theme.css and the boot-time meta tags.
export const themeBackgrounds = { light: '#f7f8fc', dark: '#141720' } as const
export type ResolvedTheme = keyof typeof themeBackgrounds
