import { media } from '../../lib/media';
import ClipPage from './ClipPage';
import '../styles/clip.css';

export const metadata = { title: 'Confetto · clipul tău' };

// One static shell: the Worker serves it for every /c/{clipId}; the id is read from location.pathname.
export default function Page() {
  return <ClipPage wall={media().wall} />;
}
