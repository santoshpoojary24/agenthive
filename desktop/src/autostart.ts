/** The text of a Linux "start at login" entry. Electron can do this itself on Windows and macOS, not on Linux. */
export function linuxAutostartEntry(execPath: string, args: string[] = []): string {
  const q = (s: string) => `"${s.replace(/([\\"`$])/g, '\\$1')}"`;
  const exec = [q(execPath), ...args.map(q)].join(' ');
  return ['[Desktop Entry]', 'Type=Application', 'Name=AgentHive', 'Comment=Keeps your AgentHive automations running', `Exec=${exec}`, 'Terminal=false', 'X-GNOME-Autostart-enabled=true', ''].join('\n');
}
