import { zipSync } from 'fflate';
import { icon } from './icons.mjs';

const guid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
export function createPackage({ origin, clientId, appId = clientId, version = '1.0.0' }) {
  if (!guid.test(clientId) || !guid.test(appId)) throw Error('Provide Entra client ID and optional Teams app ID as GUIDs.');
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw Error('Expected major.minor.patch version.');
  const host = new URL(origin);
  if (host.protocol !== 'https:' || !/^[a-z0-9.-]+\.[a-z]+$/i.test(host.hostname) ||
      host.port || host.username || host.password || host.search || host.hash || host.pathname !== '/') {
    throw Error('Provide a plain HTTPS origin with a DNS name.');
  }
  const url = host.origin;
  const manifest = {
    $schema: 'https://developer.microsoft.com/en-us/json-schemas/teams/v1.20/MicrosoftTeams.schema.json',
    manifestVersion: '1.20',
    version, id: appId,
    developer: {
      name: 'Caeiro', websiteUrl: url + '/', privacyUrl: url + '/privacy.html', termsOfUseUrl: url + '/terms.html'
    },
    name: { short: 'Caeiro', full: 'Caeiro 个人工作台' },
    description: {
      short: '集中查看你的 Teams 待回复消息、工单和项目记忆。',
      full: '在个人工作台选择需要跟进的聊天，查看回复依据，审阅草稿、接管消息、调整权限和暂停发送。'
    },
    icons: { color:'color.png', outline:'outline.png' },
    accentColor: '#104D42',
    staticTabs: [{
      entityId:'caeiro-home', name:'工作台', contentUrl:url+'/?teams=1', websiteUrl:url+'/', scopes:['personal']
    }],
    validDomains:[host.hostname],
    webApplicationInfo: { id:clientId, resource:'api://'+host.hostname+'/'+clientId }
  };
  const files = {
    'manifest.json': Buffer.from(JSON.stringify(manifest,null,2)+'\n'),
    'color.png':icon(false), 'outline.png':icon(true)
  };
  return { files, archive:zipSync(files) };
}
