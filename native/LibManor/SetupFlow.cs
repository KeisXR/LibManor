using System;

namespace LibManor;

internal enum SetupStep { Intro, Purchase, Storage, Security, Background }
internal enum SetupLanding { Booth, Json, Classification, Avatars, Assets }

// Trial UI only. A missing value belongs to an existing library, including
// copies from 2.x. Never change 2.x's setup marker or its import method.
internal sealed record SetupFlow(SetupStep Step = SetupStep.Intro, bool Json = false)
{
    internal static SetupFlow? OnLoad(bool createdEmpty, SetupFlow? pending) =>
        createdEmpty ? new() : pending != null && Enum.IsDefined(pending.Step) ? pending : null;

    internal bool CanSkip => Step is SetupStep.Storage or SetupStep.Background;
    internal SetupFlow Back() => Step == SetupStep.Intro ? this : this with { Step = Step - 1 };
    internal SetupFlow? Next() => Step == SetupStep.Background ? null : this with { Step = Step + 1 };
    internal SetupLanding Landing(long products, long unclassified, bool owned) =>
        products == 0 ? Json ? SetupLanding.Json : SetupLanding.Booth :
        unclassified > 0 ? SetupLanding.Classification : owned ? SetupLanding.Avatars : SetupLanding.Assets;
}
