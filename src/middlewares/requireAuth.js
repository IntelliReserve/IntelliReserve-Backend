const User = require("../models/user");
module.exports = async (req,res,next) => {
  if (!req.session?.user) return res.status(401).json({message:"Authentication required"});
  try {
    const user = await User.findById(req.session.user.userId).select("username role status");
    if (!user || user.status !== "active") return res.status(401).json({message:"Authentication required"});
    req.session.user = {userId:user._id, username:user.username, role:user.role, status:user.status};
    next();
  } catch(err) { next(err); }
};
