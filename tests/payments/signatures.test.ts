/**
 * Signature / hash algorithms against the documented test vectors:
 *   JazzCash pp_SecureHash  - docs/integrations/jazzcash.md §4.2 vectors A-D
 *   Easypaisa hosted AES    - docs/integrations/easypaisa.md §3.3 vectors 1-3; RSA envelope recipe §3.1
 *   Safepay webhook HMAC    - docs/integrations/cards-raast.md §6.2 vectors
 */
import { generateKeyPairSync } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import {
  buildSignedEnvelope,
  easypaisaHashPlaintext,
  easypaisaHostedHash,
  extractTopLevelObjectText,
  loadPrivateKey,
  loadPublicKey,
  signText,
  stripJsonWhitespace,
  verifySignedEnvelope,
} from '../../src/modules/payments/providers/easypaisa/crypto';
import { easypaisaAmount, easypaisaAmountToMinor } from '../../src/modules/payments/providers/easypaisa/adapter';
import { jazzcashTxnRefNo } from '../../src/modules/payments/providers/jazzcash/adapter';
import { classifyJazzcashCode } from '../../src/modules/payments/providers/jazzcash/codes';
import { computeJazzcashHash, jazzcashHashMessage, verifyJazzcashHash } from '../../src/modules/payments/providers/jazzcash/hash';
import { computeSafepaySignature, verifySafepayWebhookSignature } from '../../src/modules/payments/providers/safepay/signature';

describe('JazzCash pp_SecureHash (jazzcash.md §4.2)', () => {
  it('vector A - official guide example', () => {
    const fields = { pp_MerchantID: 'MER123', pp_OrderInfo: 'A48cvE28', pp_Amount: '2995' };
    expect(jazzcashHashMessage('0F5DD14AE2', fields)).toBe('0F5DD14AE2&2995&MER123&A48cvE28');
    expect(computeJazzcashHash('0F5DD14AE2', fields)).toBe('C7689CDA7474EB1ADCD343FD0C0B676BAD0BA66361CC46DB589BDB0DA4C1C867');
  });

  const vectorB = {
    pp_Version: '1.1',
    pp_MerchantID: '00127801',
    pp_Language: 'EN',
    pp_TxnType: 'MWALLET',
    pp_SubMerchantID: '',
    pp_Password: '0123456789',
    pp_BankID: '',
    pp_ProductID: '',
    pp_TxnRefNo: 'T20171228151528',
    pp_Amount: '10000',
    pp_TxnCurrency: 'PKR',
    pp_TxnDateTime: '20171228151527',
    pp_TxnExpiryDateTime: '20180104151527',
    pp_BillReference: 'billRef',
    pp_Description: 'This is a very good payment gateway',
    pp_ReturnURL: 'http://119.160.80.70/MerchantSimulatorPRODUCT/HttpRequestDemoServer/Index',
    ppmpf_2: '',
    ppmpf_3: '',
    ppmpf_4: '',
    ppmpf_5: '',
  };

  it('vector B - official MWALLET sample (empty values skipped)', () => {
    expect(jazzcashHashMessage('0123456789', vectorB)).toBe(
      '0123456789&10000&billRef&This is a very good payment gateway&EN&00127801&0123456789&http://119.160.80.70/MerchantSimulatorPRODUCT/HttpRequestDemoServer/Index&PKR&20171228151527&20180104151527&T20171228151528&MWALLET&1.1',
    );
    expect(computeJazzcashHash('0123456789', vectorB)).toBe('A8162B0B581C4BF96D11B1C539F9B34D45F0769DB2FFFC771AD2A0E164F58D0E');
  });

  it('vector C - official response sample proves responses are signed the same way', () => {
    const fields = { pp_ResponseCode: '000', pp_ResponseMessage: 'Thank you for Using JazzCash, your transaction was successful.', pp_TxnRefNo: 'T20220216140731' };
    expect(computeJazzcashHash('0123456789', fields)).toBe('145067841BC9A8C65D9E00C2C78AD2894672CA266D215992F307C2ADA58FB3AE');
    expect(verifyJazzcashHash('0123456789', { ...fields, pp_SecureHash: '145067841bc9a8c65d9e00c2c78ad2894672ca266d215992f307c2ada58fb3ae' })).toBe(true);
  });

  it('vector D - v2.0 wallet field set (local regression vector)', () => {
    const fields = {
      pp_Language: 'EN',
      pp_MerchantID: 'MC000000',
      pp_SubMerchantID: '',
      pp_Password: 'TestPass12',
      pp_TxnRefNo: 'PWPAY7K3D9Q',
      pp_MobileNumber: '03123456789',
      pp_CNIC: '345678',
      pp_Amount: '150000',
      pp_DiscountedAmount: '',
      pp_TxnCurrency: 'PKR',
      pp_TxnDateTime: '20261121180000',
      pp_BillReference: 'PWORD7K3D9Q',
      pp_Description: 'Poday Wala order PWORD7K3D9Q',
      pp_TxnExpiryDateTime: '20261121183000',
      ppmpf_1: '',
      ppmpf_2: '',
      ppmpf_3: '',
      ppmpf_4: '',
      ppmpf_5: '',
    };
    expect(jazzcashHashMessage('TestSalt12', fields)).toBe(
      'TestSalt12&150000&PWORD7K3D9Q&345678&Poday Wala order PWORD7K3D9Q&EN&MC000000&03123456789&TestPass12&PKR&20261121180000&20261121183000&PWPAY7K3D9Q',
    );
    expect(computeJazzcashHash('TestSalt12', fields)).toBe('A50D02655B1CDC3545EC7085A5907D0235F5365F357721C58A7D44763996F6BA');
  });

  it('negative control: including empty values or tampering changes the hash; missing hash never verifies', () => {
    const withEmpties = ['0123456789', ...Object.keys(vectorB).sort().map((k) => (vectorB as Record<string, string>)[k])].join('&');
    expect(withEmpties).not.toBe(jazzcashHashMessage('0123456789', vectorB));
    const signed = { ...vectorB, pp_SecureHash: computeJazzcashHash('0123456789', vectorB) };
    expect(verifyJazzcashHash('0123456789', signed)).toBe(true);
    expect(verifyJazzcashHash('0123456789', { ...signed, pp_Amount: '10001' })).toBe(false);
    expect(verifyJazzcashHash('wrong-salt', signed)).toBe(false);
    expect(verifyJazzcashHash('0123456789', { ...vectorB })).toBe(false);
  });

  it('pp_TxnRefNo has no hyphens and ≤ 20 chars; code classes per §5.1', () => {
    expect(jazzcashTxnRefNo('PW-PAY-7K3D9Q')).toBe('PWPAY7K3D9Q');
    expect(classifyJazzcashCode('000')).toBe('SUCCESS');
    expect(classifyJazzcashCode('121')).toBe('SUCCESS');
    expect(classifyJazzcashCode('157')).toBe('PENDING');
    expect(classifyJazzcashCode('124')).toBe('CASH');
    expect(classifyJazzcashCode('109')).toBe('NOT_FOUND');
    expect(classifyJazzcashCode('004')).toBe('CUSTOMER_FAILURE');
    expect(classifyJazzcashCode('115')).toBe('MERCHANT_ERROR');
    expect(classifyJazzcashCode('999')).toBe('TRANSIENT');
  });
});

describe('Easypaisa crypto (easypaisa.md §3)', () => {
  const KEY = 'TESTKEY-NOT-REAL';

  it('AES vector 1 - official sample plaintext', () => {
    const pt =
      'amount=250&emailAddress=test@test.com&expiryDate=20210101 151515&merchantPaymentMethod=MA_PAYMENT_METHOD&mobileNum=03698965698&orderRefNum=hashTest&paymentMethod=InitialRequest&postBackURL=http://localhost/checkoutrevamp/&storeId=43&timeStamp=2020-07-15T18:03:00';
    expect(easypaisaHostedHash(pt, KEY)).toBe(
      '/49T94i7cHUV2nrXPCgO8x0Z+dfU7Qx+wFUrJxp+FOHsqyb6Kdn+oWKlNuh4qfbNvKADJwHsFT0W7zVH54QCB0pVqSl4qQoo827aHpWb/n0NfVx3VdbsPXHdcC+2zFf7iTnkH2CL4zCX9Zjx1nfiSacsVoyuVqliOMJDjhiNSNmDTxTMt0qjuyuAHuyaVJD956HZje0PmWuy1Jj2XcJ4xdn9LhipRqZyq8KtGmpS1qdajR7U87jphY1kGvFtybVNX35TcxJMzDZ5EHSky0mUalVPEo5cs/WerodSDh47C4L8BkPz9Kz2IU6UnPkGigKQUaN6LXAulZYwz1+ETBxm8QoAdIrwHYdyiFc/zBd85HU=',
    );
  });

  it('AES vector 2 - Poday Wala /tpg/ request (alphabetical, raw values)', () => {
    const pt = easypaisaHashPlaintext({
      storeId: '12345',
      amount: '1500.0',
      postBackURL: 'https://api.example.com/api/v1/payments/callbacks/easypaisa/return/0193a1b2-0000-7000-8000-000000000001',
      orderRefNum: 'PW-PAY-7K3D9Q',
      expiryDate: '20261121 183000',
      merchantPaymentMethod: 'MA_PAYMENT_METHOD',
      emailAddress: 'customer@example.com',
      mobileNum: '03001234567',
      paymentMethod: 'InitialRequest',
      timeStamp: '2026-11-21T18:00:00',
      bankIdentificationNumber: '',
    });
    expect(easypaisaHostedHash(pt, KEY)).toBe(
      'GLUlIkFfsTfrET2MO1r+48iu4tgBfLBLsdgeFpPqDmBFbIYs/5K6HIIdYXlJ6vQ2n6dAyhhn23WLl4m9nfTV7M+V7Fxob93cLjt9MiLgNSyNgbNXuNZPfrJ1g2ZaA2Giv+pFH4PW7m5wZ+sIDLv5QIbmNTTCx21yeQ+zeo7Hilu+iyaFsbpfgCt2XlY9LZiT0fcTl2Hwy/fecW3wD2pw8ndzacpP5LIKcym5at/D+/jqO0Vhsa69Gk3KFLSMqjqx5IN5O7EXpPIO1l5ixxB39gnIbkAX6LP26UIDJLTckiMV+4Och8RcUB2W/g8mSjY1HXbnHq4I5MdFgC88hLZaoNT3Gq4UzzZnmpVBEnT3IcvKp7ZnR0a92+i5jL7DA430ngxzE45lesnWd7hGFa35/E8fGarGrEn0GmCCzhIr+Jo5xw4rI6uGcHyy6rCGXnE0SqOstnSNleTVmB2WUSNWwg==',
    );
  });

  it('AES vector 3 - legacy Index.jsf plaintext', () => {
    const pt =
      'amount=1500.0&autoRedirect=1&emailAddr=customer@example.com&expiryDate=20261121 183000&mobileNum=03001234567&orderRefNum=PW-PAY-7K3D9Q&paymentMethod=MA_PAYMENT_METHOD&postBackURL=https://api.example.com/api/v1/payments/callbacks/easypaisa/confirm/0193a1b2-0000-7000-8000-000000000001&storeId=12345';
    expect(easypaisaHostedHash(pt, KEY)).toBe(
      'eIDP+FWDgKD7ts9ea8IGoc6o6qD+EsNvco0ARthW/CVOLIy8HZy5mJ5sawk+7oEeZ4p+3wdOA9gsK6mNjE13xFZjG5tGlDeLljrGwf+PjY1RnrHbBa79e27e1nNiH5849NJIS0lY4n3OdxYdOj7jGP2ALoQaFEXovOAKe/757/AoXckgaSv7sr4FNPD5tEB+8G51vf6myzFGr/AjVKOki+2hd89zHzr0/TVT1ToJ7/moIUPxgqkoX8zeBTtM/pzCb82Zzjt9xPQuGudn71jOnR0ji3GDjOFi6SjhFjO0BgxT6M1ztPKWS8KdPu4NnhAp0nbxEH3G2O6Gv5aGRXUwuWqhnHpvY4Vpay1yDZilRYirItTGopB3J5TlQBcLfdvb4cQtYl6BUibiCazhDuFn1Q==',
    );
  });

  it('RSA v5 envelope: sign exact bytes, single Base64 (344 chars), verify raw response in any key order', () => {
    const merchant = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const request = { orderId: 'PW-PAY-7K3D9Q', storeId: '12345', transactionAmount: '1500.0', transactionType: 'MA', mobileAccountNo: '03001234567', emailAddress: 'customer@example.com' };
    const envelope = buildSignedEnvelope(request, merchant.privateKey);
    expect(envelope.signature).toHaveLength(344);
    expect(envelope.body.startsWith(`{"request":${envelope.requestText},"signature":"`)).toBe(true);
    expect(extractTopLevelObjectText(envelope.body, 'request')).toBe(envelope.requestText);

    const provider = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const responseText = '{"orderId":"PW-PAY-7K3D9Q","storeId":12345,"responseCode":"0000","responseDesc":"SUCCESS","note":"a } brace \\" inside"}';
    const signed = `{"signature":"${signText(responseText, provider.privateKey)}","response":${responseText}}`;
    expect(verifySignedEnvelope(signed, provider.publicKey)).toMatchObject({ verified: true, variant: 'raw' });
    const spaced = `{"signature":"${signText(stripJsonWhitespace(' { "a" : 1 , "b" : "x y" } '), provider.privateKey)}", "response": { "a" : 1 , "b" : "x y" } }`;
    expect(verifySignedEnvelope(spaced, provider.publicKey)).toMatchObject({ verified: true, variant: 'compact' });
    expect(verifySignedEnvelope(signed.replace('0000', '0001'), provider.publicKey).verified).toBe(false);
    expect(verifySignedEnvelope(signed, merchant.publicKey).verified).toBe(false);
  });

  it('keys load from PEM with escaped newlines and from Base64 PEM', () => {
    const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const privatePem = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const publicPem = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    expect(loadPrivateKey(privatePem.replace(/\n/g, '\\n')).asymmetricKeyType).toBe('rsa');
    expect(loadPublicKey(Buffer.from(publicPem).toString('base64')).asymmetricKeyType).toBe('rsa');
  });

  it('amount formats: whole PKR → "1500.0"; reported amounts compared in paisa', () => {
    expect(easypaisaAmount(1500)).toBe('1500.0');
    expect(easypaisaAmountToMinor(1500)).toBe(150_000);
    expect(easypaisaAmountToMinor('1500.0')).toBe(150_000);
    expect(easypaisaAmountToMinor('12.34')).toBe(1234);
  });
});

describe('Safepay X-SFPY-SIGNATURE (cards-raast.md §6.2)', () => {
  const body =
    '{"token":"evt_64b3218e-f65c-45a9-96b0-fe4e293bb879","version":"2.0.0","merchant_api_key":"sec_edeade52-46aa-483b-b87d-009d3ce41554","type":"payment.succeeded","endpoint":"http://example.com","data":{"tracker":"track_06ee38cb-981d-4158-819f-7231f28314e4","intent":"CYBERSOURCE","state":"TRACKER_ENDED","net":43525,"fee":1475,"customer_email":"hzee@gmail.com","amount":45000,"currency":"PKR","metadata":{"order_id":"AX-09u812312","source":"shopify"},"charged_at":{"seconds":1698754230,"nanos":752997627}},"created_at":{"seconds":1698754230,"nanos":912705711}}';
  const key = 'pw_test_webhook_secret_do_not_use_in_prod';
  const wholeBody = 'ad9d4f78763a459bf4b3dbe50a92276fc54c1c2b0925e3d69de05895d686d1a1eca614fc5575e9f94ac12c92355b4784b90ce01345415c21b7465074bc5b8ec6';
  const dataOnly = '05e921eeb02898d78b6922bd7c7dc1091bccadbcc401a59fad65119a38cd45332f82b02f8b97128d29ff546799c1909db822de09683aca9584ee1fb42b125880';

  it('computes the documented vectors', () => {
    expect(body).toHaveLength(557);
    expect(computeSafepaySignature(key, body)).toBe(wholeBody);
    expect(computeSafepaySignature(key, JSON.stringify(JSON.parse(body).data))).toBe(dataOnly);
  });

  it('accepts both documented signing inputs, the previous secret, and rejects everything else', () => {
    const raw = Buffer.from(body);
    expect(verifySafepayWebhookSignature(raw, wholeBody, [key])).toMatchObject({ valid: true, candidate: 'raw', secretIndex: 0 });
    expect(verifySafepayWebhookSignature(raw, dataOnly, [key])).toMatchObject({ valid: true, candidate: 'data' });
    expect(verifySafepayWebhookSignature(raw, wholeBody.toUpperCase(), [key]).valid).toBe(true);
    expect(verifySafepayWebhookSignature(raw, wholeBody, ['new-secret', key])).toMatchObject({ valid: true, secretIndex: 1 });
    expect(verifySafepayWebhookSignature(raw, wholeBody, ['other-secret']).valid).toBe(false);
    expect(verifySafepayWebhookSignature(Buffer.from(body.replace('45000', '45001')), wholeBody, [key]).valid).toBe(false);
    expect(verifySafepayWebhookSignature(raw, undefined, [key]).valid).toBe(false);
    expect(verifySafepayWebhookSignature(raw, 'abc', [key]).valid).toBe(false);
  });
});
