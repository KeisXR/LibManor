using UnityEngine;

namespace nadena.dev.modular_avatar.core
{
    public sealed class ModularAvatarObjectToggle : MonoBehaviour
    {
        [System.Serializable] public class Reference
        {
            public string referencePath;
            public GameObject targetObject;
        }
        [System.Serializable] public class Toggle
        {
            public Reference Object = new Reference();
            public bool Active;
        }
        public Toggle[] m_objects;
        public bool m_inverted;
    }
}
