import { describe, expect, test } from 'bun:test'
import { renderCloudInitTemplate } from './cloudinit.ts'

interface CloudInitMountsDoc {
  write_files?: { path: string; content: string }[]
  runcmd?: string[]
}

describe('renderCloudInitTemplate (cloudinit-mounts)', () => {
  test('renders reboot-safe systemd units and runcmd for configured mounts', () => {
    const rendered = renderCloudInitTemplate('cloudinit-mounts', {
      MOUNTS: [
        { name: 'oracleoci/oraclevdb', path: '/data' },
        { name: 'oracleoci/oraclevdc', path: '/backup' },
      ],
    })

    expect(rendered.startsWith('#cloud-config\n')).toBe(true)
    expect(rendered).not.toContain('Requires=mkfs.xfs_')
    expect(rendered).not.toContain('WantedBy=multi-user.target')

    const parsed = Bun.YAML.parse(rendered) as CloudInitMountsDoc
    const writeFiles = parsed.write_files ?? []
    expect(writeFiles).toHaveLength(4)

    const filesByPath = new Map(
      writeFiles.map((file) => [file.path, file.content])
    )

    const expectedMounts = [
      {
        name: 'oracleoci/oraclevdb',
        safeName: 'oracleoci-oraclevdb',
        path: '/data',
        safePath: 'data',
      },
      {
        name: 'oracleoci/oraclevdc',
        safeName: 'oracleoci-oraclevdc',
        path: '/backup',
        safePath: 'backup',
      },
    ]

    for (const mount of expectedMounts) {
      const mkfsUnit = filesByPath.get(
        `/etc/systemd/system/mkfs.xfs_${mount.safeName}.service`
      )
      expect(mkfsUnit).toBeDefined()
      expect(mkfsUnit).toContain('DefaultDependencies=no')
      expect(mkfsUnit).toContain('RemainAfterExit=yes')
      expect(mkfsUnit).toContain('blkid -p')
      expect(mkfsUnit).toContain(
        `Before=${mount.safePath}.mount local-fs.target shutdown.target`
      )
      expect(mkfsUnit).toContain('Conflicts=shutdown.target')
      expect(mkfsUnit).not.toContain('[Install]')
      expect(mkfsUnit).toBe(
        [
          '[Unit]',
          `Description=Oneshot systemd service to XFS format device "${mount.name}" if unformatted`,
          'DefaultDependencies=no',
          `After=dev-${mount.safeName}.device`,
          `Requires=dev-${mount.safeName}.device`,
          `Before=${mount.safePath}.mount local-fs.target shutdown.target`,
          'Conflicts=shutdown.target',
          '[Service]',
          'Type=oneshot',
          'RemainAfterExit=yes',
          `ExecStart=/bin/sh -c '/usr/sbin/blkid -p /dev/${mount.name} >/dev/null 2>&1 || /usr/sbin/mkfs.xfs /dev/${mount.name}'`,
          '',
        ].join('\n')
      )

      const mountUnit = filesByPath.get(
        `/etc/systemd/system/${mount.safePath}.mount`
      )
      expect(mountUnit).toBeDefined()
      expect(mountUnit).toContain(`Wants=mkfs.xfs_${mount.safeName}.service`)
      expect(mountUnit).not.toContain('Requires=mkfs.xfs_')
      expect(mountUnit).toContain('WantedBy=local-fs.target')
      expect(mountUnit).toBe(
        [
          '[Unit]',
          `Description=Mount "/dev/${mount.name}" at "${mount.path}"`,
          `After=mkfs.xfs_${mount.safeName}.service`,
          `Wants=mkfs.xfs_${mount.safeName}.service`,
          '[Mount]',
          `What=/dev/${mount.name}`,
          `Where=${mount.path}`,
          'Type=xfs',
          '[Install]',
          'WantedBy=local-fs.target',
          '',
        ].join('\n')
      )
    }

    expect(parsed.runcmd).toEqual([
      'sudo systemctl daemon-reload',
      "sudo systemctl enable --now 'data.mount'",
      "sudo systemctl enable --now 'backup.mount'",
    ])
  })

  test('omits write_files and runcmd when MOUNTS is empty', () => {
    const rendered = renderCloudInitTemplate('cloudinit-mounts', {
      MOUNTS: [],
    })

    expect(rendered.trim()).toBe('#cloud-config')
    expect(rendered).not.toContain('write_files')
    expect(rendered).not.toContain('runcmd')
    expect(rendered).not.toContain('daemon-reload')
  })
})
