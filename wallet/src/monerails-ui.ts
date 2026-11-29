import {boundedJson} from './bounded-response';

const identityField = (name:string,label:string,type='text',required=true) =>
  `<label>${label}<input name="${name}" type="${type}" autocomplete="off" ${required?'required':''}></label>`;

export function mountMonerails(host:HTMLElement, current:()=>boolean) {
  const abort = new AbortController();
  let token = '', busy = false, cursor: string|undefined;
  let uncertain: Record<string,unknown>|undefined, submittedAt = 0;
  host.innerHTML = `<section class="card holdings-shell monerails-panel"><h2>Monerails test cards</h2>
    <p>Complete identity verification to issue and manage a virtual test card.</p>
    <form data-connect><label>Cards access code<input name="token" type="password" autocomplete="off" required aria-describedby="cards-access-help"></label><button class="primary">Unlock cards</button></form>
    <p id="cards-access-help" class="hint">Use the access code you set as MONERAILS_OPERATOR_TOKEN in Vercel.</p>
    <p data-status role="status"></p>
    <div data-onboarding hidden>
      <details data-profile open hidden><summary>Set up your test card profile</summary><form data-create autocomplete="off">
        ${identityField('first_name','Legal first name')}${identityField('last_name','Legal last name')}
        ${identityField('email','Email','email')}${identityField('phone','International phone number','tel')}
        ${identityField('country','Country code (for example KE)')}${identityField('birth_date','Date of birth','date')}
        <label>Document type<select name="id_document"><option value="national_id">National ID</option><option value="passport">Passport</option><option value="driver_license">Driver license</option><option value="voters_card">Voter card</option></select></label>
        <label>Front or passport photo page<input name="front" type="file" accept="image/jpeg,image/png" required></label>
        <label>Back (required except for passport)<input name="back" type="file" accept="image/jpeg,image/png"></label>
        <p>JPEG or PNG, at least 600 × 400 pixels. Combined photos must be under 2.9 MB.</p>
        <button class="primary">Create test cardholder</button>
      </form></details>
      <details data-verification open hidden><summary>Verify your identity</summary><form data-verify autocomplete="off">
        ${identityField('id_number','Document number')}${identityField('birth_date','Date of birth','date',false)}
        ${identityField('place_of_birth','Place of birth','text',false)}
        ${identityField('line1','Home address')}${identityField('line2','Address line 2','text',false)}
        ${identityField('city','City')}${identityField('state','County, region or state')}${identityField('postal_code','Postal code','text',false)}
        <button class="primary">Submit test verification</button>
      </form></details>
      <button type="button" class="quiet" data-holder-status hidden>Refresh verification</button>
    </div>
    <div data-workspace hidden>
      <form data-operation>
        <label>Action<select name="action"><option value="issue">Issue card</option><option>fund</option><option>withdraw</option><option>freeze</option><option>unfreeze</option><option>terminate</option></select></label>
        <label>Card<select name="id"></select></label>
        <label>Amount in US cents (issue, fund, withdraw)<input name="amount" inputmode="numeric" pattern="[0-9]{1,8}"></label>
        <label class="check"><input type="checkbox" name="confirm" required> Apply the selected action to the test account</label>
        <button class="primary">Submit action</button>
      </form>
      <button type="button" class="quiet" data-refresh>Refresh cards</button>
      <button type="button" class="quiet" data-next hidden>Next page</button>
      <button type="button" class="quiet" data-retry hidden>Retry same request</button>
      <ul data-cards></ul>
    </div></section>`;
  const get = <T extends HTMLElement>(selector:string) => host.querySelector<T>(selector)!;
  const status = (message:string) => { if (current() && !abort.signal.aborted) get('[data-status]').textContent = message; };
  async function request(body: Record<string,unknown>) {
    const response = await fetch('/api/monerails', {
      method:'POST', headers:{'Content-Type':'application/json',Authorization:'Bearer '+token},
      body:JSON.stringify(body), signal:abort.signal, cache:'no-store', redirect:'error',credentials:'omit',
    });
    const result = await boundedJson(response, 256_000);
    if (!response.ok) throw Error(`${result.error || 'Card service unavailable'}${result.providerStatus ? ' ('+result.providerStatus+')' : ''}${result.requestId ? ' · Reference '+result.requestId : ''}`);
    return result;
  }
  async function run(work:()=>Promise<void>) {
    if (busy || !current() || abort.signal.aborted) return;
    busy = true;
    status('Contacting Monerails…');
    try { await work(); } catch (error) { status(error instanceof Error ? error.message : 'Card request failed'); }
    finally { busy = false; }
  }
  async function list(next?:string) {
    const result = await request({action:'list',cursor:next});
    if (!current() || abort.signal.aborted) return;
    const select = get<HTMLSelectElement>('[name=id]');
    const cards = get('[data-cards]');
    select.replaceChildren();
    cards.replaceChildren();
    for (const card of result.cards) {
      const label = `${card.last4 ? '•••• '+card.last4 : 'Card'} · ${card.status} · ${card.balance === null ? 'Balance unavailable' : '$'+(card.balance/100).toFixed(2)}`;
      select.add(new Option(label,card.id));
      const item = document.createElement('li');
      item.textContent = label;
      cards.append(item);
    }
    cursor = result.next;
    get('[data-next]').hidden = !cursor;
    get('[data-workspace]').hidden = false;
  }
  async function refreshEligibility() {
    const holder = await request({action:'holder-status'});
    if (!current() || abort.signal.aborted) return;
    get('[data-verification]').hidden = !['pending','rejected'].includes(holder.verification);
    if (holder.verification === 'verified') await list();
    else get('[data-workspace]').hidden = true;
    status(holder.verification === 'verified' ? 'Identity verified. Your test cards are ready to manage.' :
      `Identity status · ${holder.verification.replace('_',' ')}`);
  }
  async function mutate(body: Record<string,unknown>) {
    if (!uncertain) submittedAt = Date.now();
    if (Date.now() - submittedAt >= 23 * 60 * 60 * 1000) {
      status('Retry window expired. Reconcile this request in Monerails before attempting another action.');
      return;
    }
    uncertain = body;
    get('[data-retry]').hidden = false;
    const result = await request(body);
    uncertain = undefined;
    get('[data-retry]').hidden = true;
    const message = result.pending ? 'Accepted. Issuer result pending. Refresh cards to check status.' : `Card status · ${result.card.status}`;
    try { await list(); } catch { status(message+' Card list refresh failed.'); return; }
    status(message);
  }
  get<HTMLFormElement>('[data-connect]').onsubmit = event => {
    event.preventDefault();
    if (busy || uncertain) return;
    const input = get<HTMLInputElement>('[name=token]');
    token = input.value;
    input.value = '';
    get('[data-workspace]').hidden = true;
    get('[data-onboarding]').hidden = true;
    void run(async()=>{
      const result = await request({action:'connect'});
      if (!current() || abort.signal.aborted) return;
      get('[data-onboarding]').hidden = false;
      get('[data-profile]').hidden = result.holderConfigured;
      get('[data-holder-status]').hidden = !result.holderConfigured;
      get('[data-connect]').hidden = true;
      get('#cards-access-help').hidden = true;
      if (result.holderConfigured) await refreshEligibility();
      else status('Create your profile with synthetic details and test photos.');
    });
  };
  const photo = (file:File) => new Promise<string>((resolve,reject)=>{
    const reader = new FileReader();
    reader.onload = ()=>resolve(String(reader.result));
    reader.onerror = ()=>reject(Error('Could not read the selected photo'));
    reader.readAsDataURL(file);
  });
  function bindIdentity(selector:string,create:boolean) {
    const form = get<HTMLFormElement>(selector);
    form.onsubmit = event=>{
      event.preventDefault();
      void run(async()=>{
        const fields = new FormData(form);
        const identity:Record<string,unknown> = Object.fromEntries([...fields].flatMap(([key,value]) =>
          typeof value === 'string' && value.trim() ? [[key,value.trim()]] : []));
        if (create) {
          identity.country = String(identity.country).toUpperCase();
          const front = fields.get('front') as File;
          const back = identity.id_document === 'passport' ? undefined : fields.get('back') as File;
          const files = back ? [front,back] : [front];
          if (files.some(file=>!file?.size || !['image/jpeg','image/png'].includes(file.type)) ||
              files.reduce((sum,file)=>sum+file.size,0)>2_900_000) throw Error('Select the required JPEG or PNG photos within the upload limit.');
          identity.documents = {front:await photo(front),...(back ? {back:await photo(back)} : {})};
        } else {
          const address:Record<string,unknown> = {};
          for (const key of ['line1','line2','city','state','postal_code']) {
            if (identity[key]) address[key] = identity[key];
            delete identity[key];
          }
          identity.address = address;
        }
        if (!current() || abort.signal.aborted) return;
        const result = await request({action:create?'create-holder':'verify-holder',operationId:crypto.randomUUID(),identity});
        form.reset();
        if (!create && result.verification === 'in_review') get('[data-verification]').hidden = true;
        status(create ? `Created test cardholder ${result.id}. Set MONERAILS_CARDHOLDER_ID to this ID and redeploy before verifying.`
          : `Verification status · ${result.verification}. Check again after the issuer reviews it.`);
      });
    };
  }
  bindIdentity('[data-create]',true);
  bindIdentity('[data-verify]',false);
  get('[data-holder-status]').onclick = ()=>void run(refreshEligibility);
  get<HTMLFormElement>('[data-operation]').onsubmit = event => {
    event.preventDefault();
    if (uncertain) { status('Resolve the previous request using the same request ID before submitting another action.'); return; }
    const data = new FormData(event.currentTarget as HTMLFormElement);
    const action = String(data.get('action'));
    const body = {action,id:data.get('id'),operationId:crypto.randomUUID(),
      ...(['issue','fund','withdraw'].includes(action) ? {amount:Number(data.get('amount'))} : {})};
    void run(()=>mutate(body));
  };
  get('[data-refresh]').onclick = ()=>void run(async()=>{await list();status('Card list refreshed.');});
  get('[data-next]').onclick = ()=>void run(async()=>{await list(cursor);status('Next page loaded.');});
  get('[data-retry]').onclick = ()=>{if(uncertain)void run(()=>mutate(uncertain!));};
  return ()=>{token='';uncertain=undefined;abort.abort();host.replaceChildren();};
}
