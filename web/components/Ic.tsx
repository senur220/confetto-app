import { ICONS } from '../lib/confetto';

// An authored icon: <Ic name="check" />, same drawing as icon() in lib/confetto.
export function Ic({ name, className = '' }: { name: string; className?: string }) {
  const [kind, body] = ICONS[name] || ICONS.spark;
  return <svg className={`ic ${kind ? 'ic--fill' : ''} ${className}`} viewBox="0 0 24 24" aria-hidden="true" dangerouslySetInnerHTML={{ __html: body }} />;
}
