using UnityEngine;

namespace VRCLibMan.PortraitTestFixture
{
    [ExecuteAlways]
    public sealed class PortraitRequiredBaseProbe : MonoBehaviour
    {
        public static int TriggerCount;

        void Awake() => TriggerCount++;
        void OnEnable() => TriggerCount++;
        void Update() => TriggerCount++;
    }

    [ExecuteAlways]
    [RequireComponent(typeof(PortraitRequiredBaseProbe))]
    public sealed class PortraitDependentProbe : MonoBehaviour
    {
        public static int TriggerCount;

        void Awake() => TriggerCount++;
        void OnEnable() => TriggerCount++;
        void Update() => TriggerCount++;
    }
}
