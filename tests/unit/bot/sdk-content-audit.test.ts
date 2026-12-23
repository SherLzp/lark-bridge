import { createLarkChannel } from '@larksuite/channel';
import { describe, it, expect, vi } from 'vitest';

function localChannel() {
  return createLarkChannel({ appId:'cli_fixture',appSecret:'fixture',loggerLevel:0,
    outbound:{ retry:{maxAttempts:1},streamThrottleMs:5 } });
}
function refused() {
  return Object.assign(new Error('HTTP 400'),{response:{status:400,data:{code:230028,msg:'The messages do NOT pass the audit'}}});
}

describe('pinned channel transport and content audit', () => {
  it.each(['HTTP error','provider response'] as const)('does not downgrade an audited post: %s', async (kind) => {
    const c=localChannel(), reply=vi.spyOn(c.rawClient.im.v1.message,'reply');
    if (kind==='HTTP error') reply.mockRejectedValue(refused());
    else reply.mockResolvedValue({code:230028,msg:'content audit'});
    await expect(c.send('oc_test',{markdown:'team@example.org @Alice'},{replyTo:'om_origin'}))
      .rejects.toMatchObject({code:'content_audit_rejected'});
    expect(reply).toHaveBeenCalledTimes(1);
    const data=reply.mock.calls[0]![0]!.data;
    expect(data.msg_type).toBe('post');
    expect(data.content).toContain('team@example.org @Alice');
    expect(data.content).not.toMatch(/<at\b/);
  });

  it('preserves an explicit member mention without interpreting ordinary handles', async () => {
    const c = localChannel();
    const reply = vi.spyOn(c.rawClient.im.v1.message, 'reply').mockResolvedValue({ data: { message_id: 'om_ok' } });
    await c.send('oc_test', { markdown: 'Ask @Alice or qa@example.org' }, {
      replyTo: 'om_origin', mentions: [{ key: '@_user_1', openId: 'ou_target', name: 'Bob' }],
    });
    const post = JSON.parse(reply.mock.calls[0]![0]!.data.content);
    expect(post.zh_cn.content[0][0].text).toContain('<at user_id="ou_target">Bob</at>');
    expect(post.zh_cn.content[0][0].text).toContain('Ask @Alice or qa@example.org');
  });

  it('keeps ordinary format errors distinct from audit rejection', async () => {
    const c = localChannel();
    const reply = vi.spyOn(c.rawClient.im.v1.message, 'reply')
      .mockRejectedValueOnce({ response: { status: 400, data: { code: 230001, msg: 'invalid format' } } })
      .mockResolvedValueOnce({ data: { message_id: 'om_ok' } });
    await expect(c.send('oc_test', { markdown: 'team@example.org' }, { replyTo: 'om_origin' })).resolves.toMatchObject({ messageId: 'om_ok' });
    expect(reply.mock.calls.map(call => call[0]!.data.msg_type)).toEqual(['post', 'text']);
  });

  it('propagates an audited Markdown stream without sending the rejected summary', async () => {
    const c=localChannel();
    vi.spyOn(c.rawClient.cardkit.v1.card,'create').mockResolvedValue({data:{card_id:'card_test'}});
    vi.spyOn(c.rawClient.im.v1.message,'reply').mockResolvedValue({data:{message_id:'om_stream'}});
    const update=vi.spyOn(c.rawClient.cardkit.v1.cardElement,'content').mockRejectedValue(refused());
    const settings=vi.spyOn(c.rawClient.cardkit.v1.card,'settings').mockResolvedValue({});
    await expect(c.stream('oc_test',{markdown:async ctrl=>{await ctrl.setContent('team@example.org');}},{replyTo:'om_origin'}))
      .rejects.toMatchObject({code:'content_audit_rejected'});
    expect(update).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(settings.mock.calls)).not.toContain('team@example.org');
  });

  it('propagates an audited interactive card update without replaying it',async()=>{
    const c=localChannel();
    vi.spyOn(c.rawClient.im.v1.message,'reply').mockResolvedValue({data:{message_id:'om_stream'}});
    const patch=vi.spyOn(c.rawClient.im.v1.message,'patch').mockRejectedValue(refused());
    await expect(c.stream('oc_test',{card:{initial:{},producer:async ctrl=>{await ctrl.update({note:'team@example.org'});}}},{replyTo:'om_origin'}))
      .rejects.toMatchObject({code:'content_audit_rejected'});
    expect(patch).toHaveBeenCalledTimes(1);
  });
});
