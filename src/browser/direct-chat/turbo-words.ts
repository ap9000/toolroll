// Settings and the chat share these. The build copies them into each (scripts/browser-build.mjs), so neither loads another file.
export const projectCode = "Tests and builds run project code.";
export const alwaysAsks = "Deleting files or replacing whole files, sending data off this computer, installing software, and using secrets or files outside this chat.";
export const displayName = (name: string) => name.charAt(0).toUpperCase() + name.slice(1);
