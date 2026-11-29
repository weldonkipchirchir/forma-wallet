import {describe,it,expect,vi} from 'vitest';
import {createMonerailsHandler} from '../api/monerails.mjs';

const holder = '11111111-1111-4111-8111-111111111111';
const id = '22222222-2222-4222-8222-222222222222';
const operationId = '33333333-3333-4333-8333-333333333333';
const token = 'synthetic-operator-token-for-isolated-tests';
const env = {MONERAILS_API_KEY:'mr_test_synthetic',MONERAILS_CARDHOLDER_ID:holder,MONERAILS_OPERATOR_TOKEN:token};
const card = {object:'card',id,cardholder:holder,livemode:false,currency:'USD',status:'active',last4:'1234',balance:1000,cvc:'synthetic-sensitive-field'};
async function call(handler, body, authorization='Bearer '+token) {
  let result;
  const response = {setHeader(){},end(raw){result=JSON.parse(raw);}};
  await handler({method:'POST',headers:{authorization},body},response);
  return {status:response.statusCode,result};
}
describe('Monerails test card boundary',()=>{
  it('requires operator authorization before exposing onboarding state',async()=>{
    const fetcher = vi.fn();
    const handler = createMonerailsHandler({env,fetcher});
    expect((await call(handler,{action:'connect'},'Bearer wrong')).status).toBe(401);
    expect(await call(handler,{action:'connect'})).toEqual({status:200,result:{holderConfigured:true}});
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('creates a test holder before an ID is configured and returns no identity fields',async()=>{
    const fetcher = vi.fn(async()=>Response.json({id:holder,livemode:false,first_name:'Synthetic',verification:{status:'pending'}},{status:201}));
    const result = await call(createMonerailsHandler({env:{...env,MONERAILS_CARDHOLDER_ID:undefined},fetcher}),{
      action:'create-holder',operationId,identity:{first_name:'Synthetic',id_document:'passport',documents:{front:'data:image/png;base64,AAAA'},unexpected:'discard'}
    });
    expect(result.result).toEqual({id:holder,verification:'pending'});
    expect(JSON.parse(fetcher.mock.calls[0][1].body)).not.toHaveProperty('unexpected');
  });
  it('submits address verification only for the configured holder and preserves pending status',async()=>{
    const fetcher = vi.fn(async()=>Response.json({id:holder,livemode:false,verification:{status:'in_review'}},{status:202}));
    const result = await call(createMonerailsHandler({env,fetcher}),{action:'verify-holder',id,operationId,
      identity:{id_number:'SYNTHETIC',address:{line1:'12 Test Road',city:'Nairobi',state:'Nairobi',extra:'discard'}}});
    expect(result).toEqual({status:202,result:{id:holder,verification:'in_review'}});
    expect(fetcher.mock.calls[0][0]).toBe('https://api.monerails.com/v1/cardholders/'+holder+'/verification');
    expect(JSON.parse(fetcher.mock.calls[0][1].body).address).not.toHaveProperty('extra');
  });
  it('rejects unauthorized requests and live keys before contacting Monerails',async()=>{
    const fetcher = vi.fn();
    expect((await call(createMonerailsHandler({env,fetcher}),{action:'list'},'Bearer wrong')).status).toBe(401);
    expect((await call(createMonerailsHandler({env:{...env,MONERAILS_API_KEY:'mr_live_synthetic'},fetcher}),{action:'list'})).status).toBe(503);
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('rejects cards belonging to a different holder before any mutation',async()=>{
    const fetcher = vi.fn(async()=>Response.json({...card,cardholder:operationId}));
    expect((await call(createMonerailsHandler({env,fetcher}),{action:'fund',id,amount:100,operationId})).status).toBe(404);
    expect(fetcher).toHaveBeenCalledOnce();
  });
  it('preserves pending responses, forwards idempotency and strips sensitive fields',async()=>{
    const fetcher = vi.fn().mockResolvedValueOnce(Response.json(card)).mockResolvedValueOnce(Response.json(card,{status:202}));
    const result = await call(createMonerailsHandler({env,fetcher}),{action:'fund',id,amount:100,operationId});
    expect(result).toMatchObject({status:202,result:{pending:true,card:{id,balance:1000}}});
    expect(result.result.card).not.toHaveProperty('cvc');
    expect(fetcher.mock.calls[1][1]).toMatchObject({headers:{'Idempotency-Key':operationId},body:'{"amount":100}',redirect:'error'});
  });
});
