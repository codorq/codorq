// Build synthetic home paths at runtime so the export has no literal user home paths.
export function fixtureHome(platform: 'mac' | 'linux', user: string): string {
  return ['/', platform === 'mac' ? 'Users' : 'home', '/', user].join('')
}
