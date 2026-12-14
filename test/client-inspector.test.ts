import { expect,it } from 'vitest';
import { pathToFileURL } from 'node:url';
const load=()=>import(pathToFileURL(process.cwd()+'/src/client/web/inspector.mjs').href);
it('routes approvals and cancellation only through the selected task conversation',async()=>{
 const {createInspectorController}=await load();const calls:any[]=[];
 const controller=createInspectorController({async request(path:string,init:RequestInit){const body=JSON.parse(String(init.body));calls.push({path,body});
 const frame={version:1,conversationId:decodeURIComponent(path.split('/')[3]!),requestId:body.requestId,...(body.type==='tasks.list'?{type:'tasks.snapshot',tasks:[{id:'t1',conversationId:'conv-a',title:'Task',state:'approval'}]}:body.type==='approvals.list'?{type:'approvals.snapshot',approvals:[{taskId:'t1',approvalId:'a1',actionId:'act_0123456789abcdef',question:'Approve?',action:'Run',requiresNote:true}]}:body.type==='approval.decide'?{type:'approval.decided',approvals:[]}: {type:'task.cancelled'})};return new Response(JSON.stringify(frame)+'\n');}});
 await controller.loadTasks();await expect(controller.cancelSelected()).rejects.toThrow();await controller.selectTask('t1');
 const approval=controller.getSnapshot().approvals[0];await expect(controller.decide(approval,'approved','')).rejects.toThrow();await controller.decide(approval,'approved','Reviewed exact action');await controller.cancelSelected();
 const mutation=calls.filter(c=>['approval.decide','task.cancel'].includes(c.body.type));expect(mutation.every(c=>c.path==='/v1/conversations/conv-a/requests')).toBe(true);expect(mutation[0].body).toMatchObject({actionId:'act_0123456789abcdef',note:'Reviewed exact action',taskId:'t1',approvalId:'a1'});controller.dispose();
});
it('refreshes stale approvals without retrying a changed action',async()=>{
 const {createInspectorController}=await load();let decisions=0;let reads=0;
 const controller=createInspectorController({async request(path:string,init:RequestInit){const body=JSON.parse(String(init.body));const frame={version:1,conversationId:path.split('/')[3],requestId:body.requestId,...(body.type==='tasks.list'?{type:'tasks.snapshot',tasks:[{id:'t',conversationId:'scope',title:'T',state:'approval'}]}:body.type==='approvals.list'?{type:'approvals.snapshot',approvals:[{taskId:'t',approvalId:'a',actionId:++reads===1?'act_0000000000000001':'act_0000000000000002'}]}:{type:'request.error',code:'approval_stale',message:'Changed'})};if(body.type==='approval.decide')decisions++;return new Response(JSON.stringify(frame)+'\n');}});
 await controller.loadTasks();await controller.selectTask('t');await expect(controller.decide(controller.getSnapshot().approvals[0],'approved','')).rejects.toThrow(/Changed/);expect(decisions).toBe(1);expect(controller.getSnapshot().approvals[0].actionId).toBe('act_0000000000000002');controller.dispose();
});

it('rejects frames from another conversation instead of granting action scope',async()=>{
 const {createInspectorController}=await load();
 const controller=createInspectorController({async request(_path:string,init:RequestInit){const body=JSON.parse(String(init.body));return new Response(JSON.stringify({version:1,conversationId:'other',requestId:body.requestId,type:'tasks.snapshot',tasks:[{id:'t',conversationId:'other'}]})+'\n');}});
 await expect(controller.loadTasks()).rejects.toThrow(/scope/);expect(controller.getSnapshot().tasks).toEqual([]);controller.dispose();
});
