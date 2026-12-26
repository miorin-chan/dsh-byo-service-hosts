import type { ActivityOverlayContext } from '@miorin/dsh-activity-bus'

export {
  ACTIVITY_HUB_SERVICE,
  connectActivityHub,
  isActivityHubV1,
  type ActivityActivateContext,
  type ActivityItem,
  type ActivityOverlayContext,
  type ActivitySource,
  type ReadableSource,
  type SidebarActivityHubV1,
} from '@miorin/dsh-activity-bus'

export type OverlayContext = Pick<ActivityOverlayContext, 'closePopover' | 'focusHeading'>
