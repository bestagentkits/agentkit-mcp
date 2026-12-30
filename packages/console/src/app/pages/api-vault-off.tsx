export function OffNotice() {
  return (
    <div class="notice notice-warn" role="status">
      <strong>API Vault is off on this gateway.</strong> An operator turns it on with{' '}
      <code>API_VAULT_ENABLED=true</code>. REST collections are unavailable until then.
    </div>
  );
}
