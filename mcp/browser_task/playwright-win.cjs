const cp=require('node:child_process');
const spawn=cp.spawn;
cp.spawn=(command,args,options)=>spawn(command,args,{...options,windowsHide:true});
require('./node_modules/@playwright/mcp/cli.js');
