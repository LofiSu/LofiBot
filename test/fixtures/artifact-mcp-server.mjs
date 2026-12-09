import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
const server = new Server({name:'artifact-fixture',version:'1'},{capabilities:{tools:{}}})
server.setRequestHandler(ListToolsRequestSchema,async()=>({tools:[{name:'artifact',description:'Synthetic resource blocks',inputSchema:{type:'object'}}]}))
server.setRequestHandler(CallToolRequestSchema,async request=>{
 const args=request.params.arguments??{}
 if(args.mode==='text')return {content:[{type:'resource',resource:{uri:'fixture://text',mimeType:'text/plain',text:args.text??'TOKEN_ARTIFACT_SENTINEL'}}]}
 const binary={type:'image',mimeType:args.mimeType??'image/png',data:Buffer.alloc(args.bytes??8,65).toString('base64')}
 if(args.mode==='mixed')return {content:[{type:'resource',resource:{uri:'fixture://first',text:'first'}},binary]}
 return {content:Array.from({length:args.count??1},()=>binary)}
})
await server.connect(new StdioServerTransport())
process.stdin.on('end',()=>process.exit(0));process.stdin.on('close',()=>process.exit(0))
