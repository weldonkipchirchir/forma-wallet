import { AbiCoder } from 'ethers';
import { boundedJson } from './bounded-response';
import { tronAddress, tronHexAddress, tronQuantity, parseTronTokens, type TronToken } from './tron-core';
import { safeTokenText } from './transfer-safety';
import { discoveredTronContracts } from './tron-network';
export const TRON_MAINNET_RPC='https://api.trongrid.io';
export const TRON_MAINNET_FALLBACK='https://tron-rpc.publicnode.com';
export const TRON_MAINNET_GENESIS='00000000000000001ebf88508a03865c71d452e25f4d51194196a1d22b6653dc';
export const TRON_MAINNET_USDT='TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t';
export const tronMainnetTokenKey=(owner:string)=>`forma.tron.mainnet.tokens.v1:${tronAddress(owner)}`;
export function mainnetTronTokens(raw:string|null){let parsed:TronToken[]=[];try{if(raw&&raw.length<=300000)parsed=parseTronTokens(JSON.parse(raw));}catch{/* display-only cache */}return [{address:TRON_MAINNET_USDT,name:'Tether USD',symbol:'USDT',decimals:6},...parsed.filter(row=>row.address!==TRON_MAINNET_USDT)].slice(0,100);}
export function createTronMainnetReadApi(signal?:AbortSignal){
  const abi=AbiCoder.defaultAbiCoder();
  async function requestAt(endpoint:string,path:string,payload?:unknown){const response=await fetch(endpoint+path,{method:payload===undefined?'GET':'POST',...(payload===undefined?{}:{headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)}),signal:signal?AbortSignal.any([signal,AbortSignal.timeout(10000)]):AbortSignal.timeout(10000),credentials:'omit',redirect:'error',referrerPolicy:'no-referrer',cache:'no-store'});if(!response.ok)throw new Error('TRON Mainnet read service unavailable or rate limited.');const data=await boundedJson(response,1_000_000);if(!data||typeof data!=='object'||Array.isArray(data)||data.Error||data.error)throw new Error('TRON Mainnet returned invalid data.');return data;}
  const readPaths=new Set(['/wallet/getblockbynum','/wallet/getaccount','/wallet/triggerconstantcontract']);let endpoint=TRON_MAINNET_RPC;
  async function request(path:string,payload?:unknown){
    const read=readPaths.has(path);
    try{return await requestAt(read?endpoint:TRON_MAINNET_RPC,path,payload);}catch(error){
      if(!read||signal?.aborted||endpoint!==TRON_MAINNET_RPC)throw error;
      const genesis=await requestAt(TRON_MAINNET_FALLBACK,'/wallet/getblockbynum',{num:0});
      if(genesis.blockID!==TRON_MAINNET_GENESIS)throw Error('Wrong TRON network returned by alternate provider.');
      endpoint=TRON_MAINNET_FALLBACK;
      return path==='/wallet/getblockbynum'?genesis:requestAt(endpoint,path,payload);
    }
  }
  async function identity(){if((await request('/wallet/getblockbynum',{num:0})).blockID!==TRON_MAINNET_GENESIS)throw new Error('Wrong TRON network. Expected Mainnet genesis.');}
  async function readTronBalance(owner:string){const address=tronAddress(owner);await identity();const data=await request('/wallet/getaccount',{address,visible:true});if(data.address===undefined){if(Object.keys(data).length===0)return{balance:0n,activated:false};throw new Error('TRON account identity missing.');}if(typeof data.address!=='string'||tronAddress(data.address)!==address)throw new Error('Wrong TRON account.');return{balance:tronQuantity(data.balance??0,63),activated:true};}
  async function constant(owner:string,contract:string,selector:string,parameter=''){const data=await request('/wallet/triggerconstantcontract',{owner_address:tronAddress(owner),contract_address:tronAddress(contract),function_selector:selector,parameter,visible:true});if(data.result?.result!==true||!Array.isArray(data.constant_result)||data.constant_result.length!==1||typeof data.constant_result[0]!=='string'||!/^(?:[a-f0-9]{2})+$/i.test(data.constant_result[0])||data.constant_result[0].length>8192)throw new Error('Unsupported TRC-20 constant result.');return '0x'+data.constant_result[0];}
  async function readTrc20Balance(owner:string,contract:string){await identity();const raw=await constant(owner,contract,'balanceOf(address)',tronHexAddress(owner).slice(2).padStart(64,'0'));return tronQuantity(abi.decode(['uint256'],raw)[0].toString());}
  async function readTrc20Token(owner:string,contract:string){const address=tronAddress(contract);await identity();const [n,s,d]=await Promise.all([constant(owner,address,'name()'),constant(owner,address,'symbol()'),constant(owner,address,'decimals()')]);const name=abi.decode(['string'],n)[0],symbol=abi.decode(['string'],s)[0],decimals=Number(abi.decode(['uint256'],d)[0]);if(!safeTokenText(name,80)||!safeTokenText(symbol,20)||!Number.isInteger(decimals)||decimals<0||decimals>36)throw new Error('Unsupported TRC-20 metadata.');if(address===TRON_MAINNET_USDT){if(decimals!==6)throw new Error('Official TRON USDT decimals differ.');return{address,name:'Tether USD',symbol:'USDT',decimals:6};}return{address,name,symbol,decimals};}
  async function discoverTronContracts(owner:string){const address=tronAddress(owner);await identity();const data=await request(`/v1/accounts/${address}?only_confirmed=true`);if(data.success!==true)throw new Error('TRON discovery unavailable. Import a known contract manually.');return discoveredTronContracts(data,address);}
  return{readTronBalance,readTrc20Balance,readTrc20Token,discoverTronContracts};
}
