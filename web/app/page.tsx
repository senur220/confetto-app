import { media } from '../lib/media';
import Landing from './Landing';
import './styles/landing.css';

export default function Page() {
  return <Landing media={media()} />;
}
