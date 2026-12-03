import Job from "../models/Job.model.js";
import Application from "../models/Application.model.js";
import { uploadToCloudinary } from "../utils/uploadToCloudinary.js";
import { sendEmail } from "../utils/sendEmail.js";
import { generateCareerApplicationEmail } from "../utils/orderEmails.js";
import { getOrSetPublicCache, bumpCacheVersion } from "../utils/cache.js";
import { emailQueue, dispatchJob } from "../queues/queueManager.js";

const CAREERS_CACHE_KEY = "careers:jobs:active";
const CAREERS_CACHE_TTL = 600;

export const applyJob = async (req, res) => {
    try {
        const {
            fullName,
            email,
            phone,
            coverLetter,
            jobId,
        } = req.body;

        // Check duplicate application
        const existing = await Application.findOne({
            email,
            job: jobId,
        });

        if (existing) {
            return res.status(400).json({
                success: false,
                message: "You have already applied for this position.",
            });
        }

        // Check resume
        if (!req.file) {
            return res.status(400).json({
                success: false,
                message: "Resume is required.",
            });
        }

        // Upload resume to Cloudinary
        const uploadedResume = await uploadToCloudinary(req.file);

        // Save application
        const application = await Application.create({
            job: jobId,
            fullName,
            email,
            phone,
            coverLetter,
            resumeUrl: uploadedResume.secure_url,
            resumePublicId: uploadedResume.public_id,
        });

        // Fetch Job Details (lean read)
        const job = await Job.findById(jobId).select("title").lean();

        // Dispatch confirmation email asynchronously via Cloudflare Queue
        dispatchJob(
          emailQueue,
          "send-career-application-email",
          {
            to: email,
            fullName,
            jobTitle: job?.title || "Zusko Careers",
            applicationId: String(application._id),
          },
          async (data) => {
            await sendEmail({
              to: data.to,
              from: process.env.CAREERS_MAIL_FROM || process.env.MAIL_FROM,
              subject: `Application Received – ${data.jobTitle}`,
              html: generateCareerApplicationEmail({
                fullName: data.fullName,
                jobTitle: data.jobTitle,
              }),
            });
          },
          { jobId: `career-email-${application._id}` }
        ).catch((emailErr) =>
          console.error("Career confirmation queue error:", emailErr.message)
        );

        res.status(201).json({
            success: true,
            message: "Application submitted successfully.",
            application,
        });

    } catch (error) {
        console.error("Apply Job Error:", error);

        res.status(500).json({
            success: false,
            message: error.message,
        });
    }
};

export const getJobs = async (req, res) => {
    try {
        const isBypass = req.query?.fresh === "true" || req.query?.nocache === "true";
        const { value: jobs } = await getOrSetPublicCache({
          scope: "careers",
          baseKey: CAREERS_CACHE_KEY,
          ttlSeconds: CAREERS_CACHE_TTL,
          bypass: isBypass,
          fetcher: () =>
            Job.find({ isActive: true })
              .sort({ createdAt: -1 })
              .lean(),
        });

        res.status(200).json({
            success: true,
            jobs,
        });

    } catch (error) {
        res.status(500).json({
            success: false,
            message: error.message,
        });
    }
};

export const getApplications = async (req, res) => {
    try {
        const applications = await Application.find()
            .populate("job")
            .sort({ createdAt: -1 })
            .lean();

        res.status(200).json({
            success: true,
            applications,
        });

    } catch (error) {
        res.status(500).json({
            success: false,
            message: error.message,
        });
    }
};

export const createJob = async (req, res) => {
    try {
        const {
            title,
            department,
            location,
            type,
            salary,
            description,
            requirements,
        } = req.body;

        const job = await Job.create({
            title,
            department,
            location,
            type,
            salary,
            description,
            requirements,
        });

        await bumpCacheVersion("careers");

        res.status(201).json({
            success: true,
            message: "Job created successfully.",
            job,
        });

    } catch (error) {
        res.status(500).json({
            success: false,
            message: error.message,
        });
    }
};