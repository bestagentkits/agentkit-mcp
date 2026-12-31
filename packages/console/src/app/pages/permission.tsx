import { useShellData } from '../shell/data.js';
import { PermissionModePanel } from './permission-mode.js';
import { ToolListingPanel } from './tool-listing-switch.js';

/** Settings › Permission mode: the same panel Needs you shows, on its own page. */
export function PermissionPage() {
  const { connections } = useShellData();
  const names = new Map((connections.last?.data.items ?? []).map(({ id, name }) => [id, name] as const));
  return (
    <>
      <div class="panel-head">
        <h1>Permission mode</h1>
      </div>
      <div class="settings-column flat titled-by-page">
        <PermissionModePanel connections={names} />
        <ToolListingPanel />
      </div>
    </>
  );
}
