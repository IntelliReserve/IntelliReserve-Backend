require("dotenv").config();
const mongoose = require("mongoose");
const Resource = require("./src/models/resource");
async function main(){
 if(!process.env.MONGO_URI) throw new Error("Set MONGO_URI");
 await mongoose.connect(process.env.MONGO_URI);
 try {
 const blocks = (process.env.CAMPUS_BLOCKS || "Academic Block 1,Academic Block 2").split(",").map(s=>s.trim()).filter(Boolean);
 for(const [index,block] of blocks.entries()) for(const wing of ["A","B","C","D"]) for(let floor=1;floor<=2;floor++) for(let room=1;room<=4;room++) {
 const name = `${wing}-${floor}${String(room).padStart(2,"0")}${index ? `-B${index+1}` : ""}`;
 await Resource.updateOne({name},{$setOnInsert:{name,type:"classroom",block,wing,floor,capacity:60,creditCost:1,isActive:true}},{upsert:true});
 }
 console.log("Synthetic rooms seeded; existing resources unchanged");
 } finally {await mongoose.disconnect();}
}
main().catch(err=>{console.error(err.message);process.exitCode=1;});
