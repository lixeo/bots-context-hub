// Lightweight 280px narrow-sidebar visual primitives replacing high-padding Cards.
import { Box, Grid, Row, Text, type OrcaNode, type Tone } from 'orca'

export interface KpiItem {
  label: string
  value: string
  tone?: Tone
}

export interface CompactSectionProps {
  title?: string
  badge?: OrcaNode
  action?: OrcaNode
  children?: OrcaNode
}

export function CompactSection({ title, badge, action, children }: CompactSectionProps) {
  const hasHeader = Boolean(title || badge || action)
  return (
    <Box padding="sm" border radius="md" background="card" gap="sm">
      {hasHeader ? (
        <Row justify="between" align="center" gap="xs">
          <Box grow minWidth={0}>
            {title ? (
              <Text size="xs" weight="semibold" muted truncate>
                {title}
              </Text>
            ) : null}
          </Box>
          {badge || action ? (
            <Box shrink={false}>
              <Row gap="xs" align="center">
                {badge}
                {action}
              </Row>
            </Box>
          ) : null}
        </Row>
      ) : null}
      {children}
    </Box>
  )
}

export interface KpiGridProps {
  items: readonly KpiItem[]
}

export function KpiGrid({ items }: KpiGridProps) {
  return (
    <Grid columns={2} gap="sm">
      {items.map((item) => (
        <Box key={item.label} padding="sm" radius="sm" background="muted" gap="xs">
          <Text size="xs" muted truncate>
            {item.label}
          </Text>
          <Text size="md" weight="semibold" tone={item.tone} truncate>
            {item.value}
          </Text>
        </Box>
      ))}
    </Grid>
  )
}

export interface CompactRowProps {
  title: string
  muted?: boolean
  right?: OrcaNode
}

export function CompactRow({ title, muted, right }: CompactRowProps) {
  return (
    <Row justify="between" align="center" gap="xs">
      <Box grow minWidth={0}>
        <Text size="sm" weight="medium" muted={muted} truncate>
          {title}
        </Text>
      </Box>
      {right ? (
        <Box shrink={false}>
          <Row gap="xs" align="center">
            {right}
          </Row>
        </Box>
      ) : null}
    </Row>
  )
}
