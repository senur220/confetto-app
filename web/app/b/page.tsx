import { media } from '../../lib/media';
import Flow from './Flow';
import '../styles/flow.css';

export const metadata = { title: 'Confetto · biletul tău' };

// One static shell: the Worker serves it for every /b/{ticketCode}; the code is read from location.pathname.
export default function Page() {
  return <Flow wall={media().wall} />;
}
