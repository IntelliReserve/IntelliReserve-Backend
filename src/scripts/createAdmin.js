require("dotenv").config();
const mongoose = require("mongoose");
const bcrypt = require("bcrypt");
const User = require("../models/user");
async function main(){
 const username = process.env.BOOTSTRAP_USERNAME, password = process.env.BOOTSTRAP_PASSWORD;
 if(!process.env.MONGO_URI || !username || !password || password.length < 12 || Buffer.byteLength(password)>72) throw new Error("Set MONGO_URI, BOOTSTRAP_USERNAME, and a strong BOOTSTRAP_PASSWORD (12+ chars, max 72 bytes)");
 await mongoose.connect(process.env.MONGO_URI);
 try { if(await User.exists({username})) throw new Error("Username already exists; no account changed");
 await User.create({username,password:await bcrypt.hash(password,12),role:"admin",status:"active"}); console.log("Administrator created"); }
 finally { await mongoose.disconnect(); }
}
main().catch(err=>{console.error(err.message);process.exitCode=1;});
