const BODY = JSON.stringify({
  ok: true,
  service: 'zeta-memory-bridge',
  version: '1.7.3',
  platform: 'netlify',
  storage: 'browser-indexeddb',
  serverPersistence: false
});

function response(status = 200, body = BODY) {
  return {
    statusCode: status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store, max-age=0',
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET,HEAD,OPTIONS'
    },
    body,
  };
}

exports.handler = async function (event) {
  if (event.httpMethod === 'OPTIONS') {
    return {
      statusCode: 204,
      headers: {
        'access-control-allow-origin': '*',
        'access-control-allow-methods': 'GET,HEAD,OPTIONS',
        'access-control-max-age': '86400',
      },
      body: '',
    };
  }
  if (event.httpMethod === 'HEAD') {
    return { statusCode: 200, headers: { 'cache-control': 'no-store' }, body: '' };
  }
  return response();
};
