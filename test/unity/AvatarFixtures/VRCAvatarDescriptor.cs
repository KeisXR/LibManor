using UnityEngine;

namespace VRC.SDK3.Avatars.Components
{
    public sealed class VRCAvatarDescriptor : MonoBehaviour
    {
        [System.Serializable] public class Layer
        {
            public bool isDefault;
            public RuntimeAnimatorController animatorController;
        }
        public bool customizeAnimationLayers;
        public Layer[] baseAnimationLayers;
    }
}
