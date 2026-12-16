import { getHostComponent } from 'react-native-nitro-modules';
import RtmpPublisherViewConfig from '../nitrogen/generated/shared/json/RtmpPublisherViewConfig.json';
export const RtmpPublisherView = getHostComponent('RtmpPublisherView', () => RtmpPublisherViewConfig);
export { requestRtmpPermissions } from './permissions';
