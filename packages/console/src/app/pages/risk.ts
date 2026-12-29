/** Risk words the gateway uses, as impact a person can read. */
export function riskImpact(risk: string): string {
  switch (risk) {
    case 'read':
      return 'Reads data only';
    case 'write':
      return 'Changes data';
    case 'destructive':
      return 'Can delete or overwrite data';
    case 'unknown':
      return 'Unknown: the upstream declares nothing the gateway can classify';
    default:
      return `Risk ${risk}`;
  }
}
