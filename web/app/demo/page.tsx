import { media } from '../../lib/media';
import Prezentare from './Prezentare';
import '../styles/flow.css';
import './demo.css';

export const metadata = { title: 'Confetto · cum funcționează' };

export default function Page() {
  return <Prezentare wall={media().wall} />;
}
