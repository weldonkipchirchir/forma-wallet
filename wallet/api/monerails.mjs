import {createHash, timingSafeEqual} from 'node:crypto';

const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value);
const hash = value => createHash('sha256').update(value).digest();
const amountValid = value => Number.isSafeInteger(value) && value >= 1 && value <= 10_000_000;
const actions = new Set(['issue', 'fund', 'withdraw', 'freeze', 'unfreeze', 'terminate']);

export function createMonerailsHandler({env = process.env, fetcher = fetch} = {}) {
  return async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const send = (status, data) => { res.statusCode = status; res.end(JSON.stringify(data)); };
    if (req.method !== 'POST') return send(405, {error:'POST required'});
    const {MONERAILS_API_KEY:key, MONERAILS_CARDHOLDER_ID:holder, MONERAILS_OPERATOR_TOKEN:token} = env;
    const auth = req.headers?.authorization;
    if (!token || token.length < 32 || typeof auth !== 'string' || auth.length > 512 ||
        !timingSafeEqual(hash(auth), hash('Bearer '+token))) return send(401, {error:'Operator authorization required'});
    if (!key?.startsWith('mr_test_')) return send(503, {error:'Configure the Monerails test key'});
    const origin = req.headers?.origin;
    if (origin && origin !== 'https://'+req.headers.host) return send(403, {error:'Origin denied'});
    const request = async (path, body, operationId) => {
      const response = await fetcher('https://api.monerails.com/v1'+path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {Authorization:'Bearer '+key, 'Content-Type':'application/json',
          ...(operationId ? {'Idempotency-Key':operationId} : {})},
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect:'error', signal:AbortSignal.timeout(12000)
      });
      if (!response.ok) {
        const requestId = response.headers.get('request-id');
        throw {providerStatus:response.status, requestId:/^[\w-]{1,100}$/.test(requestId || '') ? requestId : undefined};
      }
      const chunks = [];
      let size = 0;
      for await (const chunk of response.body) {
        size += chunk.length;
        if (size > 256_000) throw Error('Large response');
        chunks.push(chunk);
      }
      return {status:response.status, value:JSON.parse(Buffer.concat(chunks).toString('utf8'))};
    };
    const owned = card => card?.object === 'card' && uuid(card.id) && card.cardholder === holder &&
        card.livemode === false && card.currency === 'USD';
    const summary = card => {
      if (!owned(card)) throw Error('Unexpected card');
      return {id:card.id, status:['pending','active','frozen','terminated','failed'].includes(card.status) ? card.status : 'unknown',
        last4:typeof card.last4 === 'string' && /^\d{4}$/.test(card.last4) ? card.last4 : null,
        balance:Number.isSafeInteger(card.balance) ? card.balance : null};
    };
    try {
      const raw = typeof req.body === 'string' ? req.body : JSON.stringify(req.body);
      if (!raw || Buffer.byteLength(raw) > 4_000_000) return send(400, {error:'Request exceeds the upload limit'});
      const {action,id,amount,operationId,cursor,identity} = JSON.parse(raw);
      if (action === 'connect') return send(200,{holderConfigured:uuid(holder)});
      if (action === 'create-holder' || action === 'verify-holder') {
        if (!uuid(operationId) || !identity || typeof identity !== 'object') return send(400,{error:'Invalid identity request'});
        const create = action === 'create-holder';
        if (!create && !uuid(holder)) return send(503,{error:'Configure the test cardholder ID first'});
        const pick = (object, fields) => Object.fromEntries(fields.filter(field => typeof object?.[field] === 'string').map(field=>[field,object[field].trim()]));
        const data = create
          ? {...pick(identity,['first_name','last_name','email','phone','country','birth_date','id_document']),type:'customer'}
          : {...pick(identity,['id_number','birth_date','place_of_birth']),address:pick(identity.address,['line1','line2','city','state','postal_code'])};
        if (create) {
          const documents = pick(identity.documents,['front','back']);
          const image = value => typeof value === 'string' && /^data:image\/(?:jpeg|png);base64,[A-Za-z0-9+/]+={0,2}$/.test(value);
          if (!image(documents.front) || (data.id_document !== 'passport' && !image(documents.back))) return send(400,{error:'Upload the required JPEG or PNG document photos'});
          data.documents = {front:documents.front,...(data.id_document !== 'passport' ? {back:documents.back} : {})};
        }
        const {value,status} = await request(create ? '/cardholders' : '/cardholders/'+holder+'/verification',data,operationId);
        if (value.livemode !== false || !uuid(value.id) || (!create && value.id !== holder)) throw Error('Unexpected cardholder');
        const verification = value.verification?.status;
        return send(status === 202 ? 202 : 200,{id:value.id,verification:['pending','in_review','verified','rejected'].includes(verification)?verification:'unknown'});
      }
      if (!uuid(holder)) return send(503,{error:'Configure the test cardholder ID'});
      if (action === 'holder-status') {
        const {value} = await request('/cardholders/'+holder);
        if (value.id !== holder || value.livemode !== false) throw Error('Unexpected cardholder');
        const verification = value.verification?.status;
        return send(200,{id:holder,verification:['pending','in_review','verified','rejected'].includes(verification)?verification:'unknown'});
      }
      if (action === 'list') {
        if (cursor !== undefined && !uuid(cursor)) return send(400, {error:'Invalid cursor'});
        const {value} = await request('/cards?'+new URLSearchParams({cardholder:holder,limit:'20',...(cursor ? {starting_after:cursor} : {})}));
        if (!Array.isArray(value.data) || value.data.length > 20 || !value.data.every(owned)) throw Error('Invalid card list');
        return send(200, {cards:value.data.map(summary), next:value.has_more === true ? value.data.at(-1)?.id : undefined});
      }
      if (!actions.has(action) || !uuid(operationId) ||
          (['issue','fund','withdraw'].includes(action) && !amountValid(amount))) return send(400,{error:'Invalid operation'});
      let result;
      if (action === 'issue') {
        const {value} = await request('/cardholders/'+holder);
        if (value.id !== holder || value.livemode !== false || value.verification?.status !== 'verified') return send(409,{error:'A verified test cardholder is required'});
        result = await request('/cards',{cardholder:holder,amount},operationId);
      } else {
        if (!uuid(id)) return send(400,{error:'Invalid card ID'});
        const {value} = await request('/cards/'+id);
        if (!owned(value) || value.id !== id) return send(404,{error:'Card unavailable'});
        result = await request('/cards/'+id+'/'+action,['fund','withdraw'].includes(action) ? {amount} : {},operationId);
        if (result.value.id !== id) throw Error('Unexpected card ID');
      }
      return send(result.status === 202 ? 202 : 200,{pending:result.status === 202,card:summary(result.value)});
    } catch (error) {
      const status = error?.providerStatus;
      return send(status === 429 ? 429 : 502, {error:'Monerails could not confirm the request',providerStatus:status,requestId:error?.requestId});
    }
  };
}

export default createMonerailsHandler();
