export function OffNotice() {
  return (
    <div class="notice notice-warn" role="status">
      <strong>API Vault is not turned on here.</strong> Ask the person who runs this gateway to turn it on.
      <details>
        <summary>For the person who runs it</summary>
        Set <code>API_VAULT_ENABLED=true</code> and restart the gateway.
      </details>
    </div>
  );
}
