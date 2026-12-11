import { NotFoundError } from "../errors.js";
import type { ProfileRepository, ProfileSettings } from "../repositories/profileRepository.js";

// Routes call services, never repositories (LLD import boundaries).
export function createProfileService(profiles: Pick<ProfileRepository, "findById" | "update">) {
    return {
        async getProfile(userId: string) {
            const profile = await profiles.findById(userId);
            // Only if the account was deleted after the auth middleware's check.
            if (!profile) throw new NotFoundError();
            return profile;
        },

        // Values are validated by the route.
        async update(userId: string, settings: ProfileSettings) {
            const profile = await profiles.update(userId, settings);
            if (!profile) throw new NotFoundError();
            return profile;
        },
    };
}

export type ProfileService = ReturnType<typeof createProfileService>;
