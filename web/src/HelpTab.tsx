import { APP_VERSION } from './version'

// The operator Help hub (task eff64805): the documentation this installation ships, grouped by
// what the operator is trying to do. Every href is one of the server's allowlisted /docs/ routes.
type HelpLink = { label: string; href: string; description: string; inApp?: boolean }
type HelpSection = { id: string; title: string; links: HelpLink[] }

export const HELP_SECTIONS: HelpSection[] = [
  {
    id: 'start',
    title: 'Getting started',
    links: [
      { label: 'What Codorq is', href: '/docs/README.md', description: 'A short introduction to the runtime and what it coordinates.' },
      { label: 'Quick Start', href: '/docs/user/QUICK_START.html', description: 'Set up one workspace and reach a first independent Git QA on a reviewed commit.' },
      { label: 'Getting started guide', href: '/docs/user/GETTING_STARTED.md', description: 'Prerequisites, agent setup, the first workspace and hooks.' }
    ]
  },
  {
    id: 'use',
    title: 'Using Codorq',
    links: [
      { label: 'User manual', href: '/docs/user/USER_MANUAL.html', description: 'The operator manual: Cockpit, work, agents, approvals and lifecycle.' },
      { label: 'User manual (Markdown)', href: '/docs/user/USER_MANUAL.md', description: 'Plain text version of the operator manual.' },
      { label: 'Configuration', href: '/docs/user/CONFIGURATION.md', description: 'Environment variables and settings, with their defaults.' },
      { label: 'UI glossary', href: '/docs/user/UI_GLOSSARY.md', description: 'What each term on these pages means.' },
      { label: 'Tools reference', href: '/docs/user/TOOLS_REFERENCE.md', description: 'Every MCP tool agents use, and the rules each one enforces.' },
      { label: 'Backup and restore', href: '/docs/user/BACKUP_AND_RESTORE.md', description: 'Back up the Postgres database and restore it safely.' },
      { label: 'tmux cheatsheet', href: '/docs/user/TMUX_OPERATOR_CHEATSHEET.md', description: 'Commands for watching and steering agent panes.' }
    ]
  },
  {
    id: 'agents',
    title: 'Agents and wakes',
    links: [
      { label: 'Agent guidelines', href: '/docs/agents/AGENT_GUIDELINES.md', description: 'How agents check in, claim work, are woken and hand off.' },
      { label: 'Role guides', href: '/docs/agents/ROLE_GUIDES.md', description: 'Lead, developer, reviewer and QA responsibilities.' },
      { label: 'Agent family notes', href: '/docs/agents/FAMILY_GUIDELINES.md', description: 'Codex, Claude, Antigravity and OpenCode specifics.' },
      { label: 'Multi-agent plan execution', href: '/docs/agents/MULTI_AGENT_PLAN_EXECUTION.md', description: 'Running a plan across several agents, stage by stage.' }
    ]
  },
  {
    id: 'troubleshoot',
    title: 'Troubleshooting',
    links: [
      { label: 'Execution environment checks', href: '#admin/execution-environment', description: 'Run preflight for this machine and each agent CLI.', inApp: true },
      { label: 'Troubleshooting in the user manual', href: '/docs/user/USER_MANUAL.html#troubleshooting', description: 'Open the Troubleshooting section of the manual.' },
      { label: 'Preflight smoke matrix', href: '/docs/user/PREFLIGHT_SMOKE_MATRIX.md', description: 'What to verify on each operating system.' },
      { label: 'Reporting a Codorq issue', href: '/docs/user/GETTING_STARTED.md', description: 'See "Reporting Codorq Issues" in the getting started guide.' }
    ]
  },
  {
    id: 'release',
    title: `Release notes · ${APP_VERSION}`,
    links: [
      { label: `Source changelog for ${APP_VERSION}`, href: '/docs/CHANGELOG.md', description: 'Release notes and day-by-day changes.' }
    ]
  }
]

export function HelpTab() {
  return (
    <div className="help-page">
      <div className="section-head-inline">
        <div>
          <h2 tabIndex={-1}>Help</h2>
          <p className="muted">Guides shipped with Codorq {APP_VERSION}. Documents open in a new tab.</p>
        </div>
      </div>
      <div className="help-sections">
        {HELP_SECTIONS.map((section) => (
          <section key={section.id} className="help-section" aria-labelledby={`help-${section.id}`}>
            <h3 id={`help-${section.id}`}>{section.title}</h3>
            <ul className="help-links">
              {section.links.map((link) => (
                <li key={`${section.id}-${link.label}`}>
                  <a href={link.href} {...(link.inApp ? {} : { target: '_blank', rel: 'noopener noreferrer' })}>{link.label}</a>
                  <span className="muted">{link.description}</span>
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>
    </div>
  )
}
