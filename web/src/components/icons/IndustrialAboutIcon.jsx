import raw from './svg/about.svg?raw';
import { RawIcon } from './RawIcon.jsx';

export function IndustrialAboutIcon({ className = 'sx-sidebar-icon-svg', ...props }) {
  return <RawIcon src={raw} className={className} {...props} />;
}
